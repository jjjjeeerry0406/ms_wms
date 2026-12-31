"""夢想倉庫的後台。只用 Python 內建功能（3.9 以上），不需要安裝套件。

啟動：            python server.py
忘記管理員密碼：  python server.py --reset-password admin

資料存在 data/warehouse.db（零件、借還紀錄、管理員、照片），每天自動備份到 data/backups。
網頁把「改了哪幾筆」送來，後台檢查權限、內容與庫存後才存。每筆資料都記著最後修改的版本，
送來的修改如果是根據舊版本做的就退回，不會蓋掉別人剛存的內容。
"""
import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import sqlite3
import sys
import threading
import time
import unicodedata
from datetime import date, datetime, timedelta
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parent
# 只提供這幾個檔案，資料庫和程式碼不會被下載
FILES = {
    '/': ('index.html', 'text/html; charset=utf-8'),
    '/index.html': ('index.html', 'text/html; charset=utf-8'),
    '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
    '/data.js': ('data.js', 'text/javascript; charset=utf-8'),
    '/style.css': ('style.css', 'text/css; charset=utf-8'),
    '/logo.svg': ('logo.svg', 'image/svg+xml'),
}
TABLES = ('projects', 'depts', 'parts', 'loans', 'denied', 'admins')
SESSION_HOURS = 12
MIN_PASSWORD = 8
MAX_JSON = 32 * 1024 * 1024
MAX_PHOTO = 4 * 1024 * 1024
MAX_LOOSE_PHOTOS = 300  # 沒登入的人上傳後還沒用到的照片，最多留幾張
KEEP_BACKUPS = 14
WAIT_SECONDS = 25  # 網頁等待更新時，最久多久回覆一次
MAX_WAITING = 300
NAME = 'moonshine.wms'  # 用「設定網址.bat」或公司的 DNS 登記後，可以用這個名稱打開
PORTS = (80, 8000)  # 80 是網址不用加數字的連接埠；被占用時還有 8000


class Problem(Exception):
    """要告訴使用者的錯誤；409 代表資料已被別人更新，網頁會重新讀取後再試。"""

    def __init__(self, text, status=400):
        super().__init__(text)
        self.text, self.status = text, status


def conflict(text='這筆資料已被其他人更新，請重新查看'):
    return Problem(text, 409)


def today(offset=0):
    return (date.today() + timedelta(days=offset)).isoformat()


INVISIBLE = re.compile('[\u200b\u200e\u200f\u2060\ufeff]')


def clean(v):
    return INVISIBLE.sub('', v).strip()


def plain(v):
    """和網頁的 plain() 相同：忽略空格、大小寫與全形半形。"""
    return re.sub(r'\s', '', unicodedata.normalize('NFKC', clean(str(v or ''))).lower())


def upper(v):
    return unicodedata.normalize('NFKC', v).upper()


# ---------- 密碼 ----------
def hash_password(password, salt=None):
    salt = salt or secrets.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=2 ** 14, r=8, p=1)
    return salt.hex() + ':' + key.hex()


def check_password(password, saved):
    return hmac.compare_digest(hash_password(password, bytes.fromhex(saved.split(':')[0])), saved)


NOBODY = hash_password(secrets.token_hex(8))  # 帳號不存在時也算一次，才不會從回應時間看出有沒有這個帳號


# ---------- 內容檢查 ----------
def need(ok, text):
    if not ok:
        raise Problem(text)


def is_text(v, most, blank=False):
    return isinstance(v, str) and len(v) <= most and (blank or bool(clean(v)))


def is_count(v, least=0):
    return type(v) is int and least <= v <= 10 ** 9


def is_day(v):
    if not isinstance(v, str) or not re.fullmatch(r'\d{4}-\d\d-\d\d', v):
        return False
    try:
        date.fromisoformat(v)
        return True
    except ValueError:
        return False


def is_time(v):
    if not isinstance(v, str) or not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d', v):
        return False
    try:
        datetime.strptime(v, '%Y-%m-%dT%H:%M')
        return True
    except ValueError:
        return False


def only(v, keys, what):
    need(isinstance(v, dict) and set(v) <= set(keys), f'{what}的格式不正確。')


def check_codes(v):
    need(isinstance(v, list) and all(is_text(c, 100) for c in v) and len(set(v)) == len(v), '產品編號的格式不正確。')


def check_photos(v):
    need(isinstance(v, list) and len(v) <= 200, '照片的格式不正確。')
    for p in v:
        if isinstance(p, str):
            need(re.fullmatch(r'img:[\w-]{1,80}', p), '照片的格式不正確。')
        else:
            only(p, ('kind', 'label'), '照片')
            need(p.get('kind') in ('bearing', 'gear', 'motor', 'rail', 'camera', 'board', 'box') and is_text(p.get('label', ''), 200, True), '照片的格式不正確。')


def check_acc(v):
    need(isinstance(v, list), '配件的格式不正確。')
    for a in v:
        only(a, ('name', 'qty'), '配件')
        need(is_text(a.get('name'), 60) and is_count(a.get('qty')), '配件的名稱或數量不正確。')
    need(len({upper(a['name']) for a in v}) == len(v), '配件重複了。')


def check_part(p):
    only(p, ('id', 'name', 'project', 'dept', 'coded', 'acc', 'places', 'gone'), '零件')
    need(is_text(p.get('name'), 60), '零件名稱不正確。')
    need(is_text(p.get('project'), 60, True) and is_text(p.get('dept'), 60, True), '零件的專案或部門不正確。')
    need(isinstance(p.get('coded', False), bool) and isinstance(p.get('gone', False), bool), '零件的格式不正確。')
    check_acc(p.get('acc'))
    need(isinstance(p.get('places'), list) and p['places'], '零件至少要有一個位置。')
    for x in p['places']:
        only(x, ('place', 'qty', 'codes', 'photos'), '存放位置')
        need(is_text(x.get('place'), 60) and is_count(x.get('qty')), '位置名稱或數量不正確。')
        check_codes(x.get('codes', []))
        need(not p.get('coded') or len(x.get('codes', [])) == x['qty'], '產品編號和數量不一致。')
        check_photos(x.get('photos'))
    need(len({x['place'] for x in p['places']}) == len(p['places']), '存放位置重複了。')


def check_back(b, receiver_needed):
    only(b, ('receiver', 'place', 'date', 'photos', 'qty', 'codes', 'acc'), '歸還紀錄')
    need(is_text(b.get('receiver'), 60, not receiver_needed), '歸還接收人不正確。')
    need(is_text(b.get('place'), 60) and is_day(b.get('date')), '歸還地點或日期不正確。')
    check_photos(b.get('photos'))
    need(is_count(b.get('qty', 0)), '歸還數量不正確。')
    check_codes(b.get('codes', []))
    check_acc(b.get('acc', []))


LOAN_KEYS = ('id', 'partId', 'from', 'qty', 'codes', 'acc', 'borrower', 'borrowerUnit', 'lender', 'lenderUnit', 'lenderAccount',
             'start', 'due', 'ret', 'pending', 'plan', 'back', 'denied')


def check_loan(l, denied=False):
    only(l, LOAN_KEYS, '借還紀錄')
    need(is_text(l.get('partId'), 20) and is_text(l.get('from'), 60), '借還紀錄的零件或位置不正確。')
    need(is_count(l.get('qty')), '借用數量不正確。')
    check_codes(l.get('codes'))
    need(not l['codes'] or len(l['codes']) == l['qty'], '產品編號和數量不一致。')
    check_acc(l.get('acc'))
    need(is_text(l.get('borrower'), 60), '借出者不正確。')
    for k in ('borrowerUnit', 'lender', 'lenderUnit', 'lenderAccount'):
        need(l.get(k) is None or is_text(l[k], 60, True), '借還紀錄的人名或單位不正確。')
    need(is_day(l.get('start')) and is_day(l.get('due')), '借還紀錄的日期不正確。')
    need(isinstance(l.get('pending', False), bool), '借還紀錄的格式不正確。')
    if l.get('plan') is not None:
        only(l['plan'], ('time', 'place'), '交付資料')
        need(is_time(l['plan'].get('time')) and is_text(l['plan'].get('place'), 60), '預計交付時間或地點不正確。')
    if l.get('ret') is not None:
        check_back(l['ret'], True)
    if l.get('back') is not None:
        check_back(l['back'], False)
        fits_loan(l['back'], l)
    need(is_day(l.get('denied')) if denied else l.get('denied') is None, '借還紀錄的格式不正確。')


def fits_loan(b, l):
    """登記歸還的內容不能超過這筆借走的。"""
    need(b.get('qty', 0) <= l['qty'] and set(b.get('codes', [])) <= set(l['codes']), '歸還的數量或產品編號和借出的不一致。')
    need(not l['codes'] or len(b.get('codes', [])) == b.get('qty', 0), '歸還的產品編號和數量不一致。')
    have = {a['name']: a['qty'] for a in l['acc']}
    need(all(a['qty'] <= have.get(a['name'], 0) for a in b.get('acc', [])), '歸還的配件超過借出的數量。')


def check_record(table, rid, v):
    if table == 'depts':
        need(is_text(v, 60) and v == rid, '部門名稱不正確。')
    elif table == 'projects':
        only(v, ('code', 'name'), '專案')
        need(is_text(v.get('code'), 60) and v['code'] == rid and is_text(v.get('name'), 60, True), '專案編號或名稱不正確。')
    else:
        need(isinstance(v, dict) and v.get('id') == rid and re.fullmatch(r'P-\d{1,12}' if table == 'parts' else r'L-\d{1,12}', rid), '資料編號不正確。')
        check_part(v) if table == 'parts' else check_loan(v, table == 'denied')


def repeated_codes(data):
    seen, again = set(), set()
    for p in data['parts'].values():
        if not p.get('gone'):
            for x in p['places']:
                for c in x.get('codes', []):
                    (again if upper(c) in seen else seen).add(upper(c))
    for l in data['loans'].values():
        if not l.get('ret'):
            for c in l['codes']:
                (again if upper(c) in seen else seen).add(upper(c))
    return again


# ---------- 庫存 ----------
def put_back(p, l):
    if l['qty']:
        x = next((x for x in p['places'] if x['place'] == l['from']), None)
        if not x:
            p['places'].append({'place': l['from'], 'qty': l['qty'], 'photos': [], 'codes': list(l['codes'])})
        else:
            x['qty'] += l['qty']
            x['codes'] = sorted(x.get('codes', []) + l['codes'], key=lambda c: [int(t) if re.fullmatch('[0-9]+', t) else t.lower() for t in re.split(r'([0-9]+)', c)])
    for a in l['acc']:
        mine = next((b for b in p['acc'] if b['name'] == a['name']), None)
        if mine:
            mine['qty'] += a['qty']
        else:
            p['acc'].append(dict(a))


def take_out(p, l):
    x = next((x for x in p['places'] if x['place'] == l['from']), None)
    codes = x.get('codes', []) if x else []
    if not x or x['qty'] < l['qty'] or not set(l['codes']) <= set(codes):
        raise conflict('庫存已變動，請重新選擇。')
    need(len(l['codes']) == (l['qty'] if p.get('coded') else 0), '請選擇產品編號。')
    x['qty'] -= l['qty']
    x['codes'] = [c for c in codes if c not in l['codes']]
    for a in l['acc']:
        mine = next((b for b in p['acc'] if b['name'] == a['name']), None)
        if not mine or mine['qty'] < a['qty']:
            raise conflict(f'配件「{a["name"]}」的庫存已變動，請重新選擇。')
        mine['qty'] -= a['qty']


def copy(v):
    return json.loads(json.dumps(v))


class Store:
    def __init__(self, folder):
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)  # 有人存檔時，叫醒正在等更新的網頁
        self.waiting = 0
        self.con = sqlite3.connect(str(self.folder / 'warehouse.db'), check_same_thread=False, timeout=15, isolation_level=None)
        self.con.execute('pragma journal_mode=wal')
        self.con.execute('pragma synchronous=full')
        # 刪除的資料 json 是空值，留著版本才知道別人刪過，復原時也能回到原本的順序
        self.con.executescript('''
            create table if not exists meta(key text primary key, value text);
            create table if not exists records(tbl text, id text, pos integer, ver integer, json text, primary key(tbl, id));
            create table if not exists secrets(account text primary key, hash text);
            create table if not exists sessions(token text primary key, account text, until real);
            create table if not exists photos(id text primary key, type text, data blob, made real);
            create table if not exists done(key text primary key, made real);
        ''')
        self.load()

    def load(self):
        row = self.con.execute("select value from meta where key='version'").fetchone()
        self.version = int(row[0]) if row else 0
        self.rows = {t: {} for t in TABLES}
        for t, rid, pos, ver, text in self.con.execute('select tbl, id, pos, ver, json from records order by pos'):
            self.rows[t][rid] = [pos, ver, json.loads(text) if text is not None else None]

    def live(self):
        return {t: {k: r[2] for k, r in sorted(rows.items(), key=lambda x: x[1][0]) if r[2] is not None} for t, rows in self.rows.items()}

    def save(self, edits, key=None, also=()):
        """edits 是 [(資料表, 編號, 新內容或 None)]；全部成功才算數。"""
        ver = self.version + 1
        try:
            self.con.execute('begin immediate')
            for t, rid, v in edits:
                old = self.rows[t].get(rid)
                if old:
                    pos = old[0]
                else:
                    all_pos = [r[0] for r in self.rows[t].values()] or [0]
                    pos = min(all_pos) - 1 if t == 'parts' else max(all_pos) + 1  # 新的零件排最前面
                self.rows[t][rid] = [pos, ver, v]
                self.con.execute('insert or replace into records values(?,?,?,?,?)', (t, rid, pos, ver, None if v is None else json.dumps(v, ensure_ascii=False)))
            for sql, args in also:
                self.con.execute(sql, args)
            if key:
                self.con.execute('insert into done values(?,?)', (key, time.time()))
            self.con.execute("insert or replace into meta values('version', ?)", (str(ver),))
            self.con.execute('commit')
            self.version = ver
            self.changed.notify_all()
        except BaseException:
            if self.con.in_transaction:
                self.con.execute('rollback')
            self.load()
            raise

    def wait(self, version, token, me):
        """等到資料和 version 不同、登入身分改變，或時間到。"""
        with self.changed:
            if self.waiting < MAX_WAITING:
                self.waiting += 1
                try:
                    self.changed.wait_for(lambda: self.version != version or self.who_is(token) != me, WAIT_SECONDS)
                finally:
                    self.waiting -= 1

    # ----- 讀取 -----
    def state(self, me, who):
        data = self.live()
        out = {'v': self.version, 'me': me or '', 'db': {t: list(rows.values()) for t, rows in data.items()}}
        if me:
            return out
        # 沒登入的人看不到別人的資料：只有查詢的姓名或產品編號符合時才給完整內容
        names = [plain(w) for w in who if plain(w)]
        db = out['db']
        db['admins'] = []
        db['denied'] = [l for l in db['denied'] if mine(l, names) and l['denied'] >= today(-30)]
        db['loans'] = [l if mine(l, names) else hidden(l) for l in db['loans'] if mine(l, names) or not l.get('ret') and not l.get('pending')]
        for t in ('loans', 'denied'):
            db[t] = [{k: v for k, v in l.items() if k != 'lenderAccount'} for l in db[t]]
        return out

    # ----- 修改 -----
    def change(self, me, body):
        with self.lock:
            key = body.get('key')
            need(is_text(key, 80), '格式不正確。')
            who, changes, base = body.get('who', []), body.get('changes'), body.get('v')
            need(isinstance(who, list) and len(who) <= 10 and all(is_text(w, 100, True) for w in who), '格式不正確。')
            need(is_count(base) and isinstance(changes, list) and changes, '格式不正確。')
            if not self.con.execute('select 1 from done where key=?', (key,)).fetchone():  # 網路不穩時重送的，不要做第二次
                seen = set()
                for c in changes:
                    need(isinstance(c, dict) and c.get('t') in TABLES and is_text(c.get('id'), 60) and isinstance(c.get('old'), bool) and (c['t'], c['id']) not in seen, '格式不正確。')
                    seen.add((c['t'], c['id']))
                if me:
                    self.save(*self.admin_edits(me, base, changes, key))
                else:
                    self.save(self.visitor_edits(base, changes, [plain(w) for w in who if plain(w)]), key)
            return self.state(me, who)

    def fresh(self, base, c):
        """要改的這一筆還是不是使用者當時看到的樣子。"""
        row = self.rows[c['t']].get(c['id'])
        exists = bool(row) and row[2] is not None
        if exists != c['old'] or exists and row[1] > base:
            raise conflict()
        return row[2] if exists else None

    def admin_edits(self, me, base, changes, key):
        before, after, edits, also = self.live(), self.live(), [], []
        for c in changes:
            t, rid, v = c['t'], c['id'], c.get('val')
            old = self.fresh(base, c)
            if t == 'admins':
                v = self.admin_account(me, rid, v, old, after, also)
            elif v is not None:
                check_record(t, rid, v)
            if v is None:
                after[t].pop(rid, None)
            else:
                after[t][rid] = v
            edits.append((t, rid, v))
        need(after['admins'], '至少要留一位管理員。')
        for t, rid, v in edits:
            if v is None:
                continue
            if t == 'parts' and not v.get('gone'):
                need(v['project'] or v['dept'], '專案編號和歸屬部門不能同時不歸屬。')
                if v['project'] and v['project'] not in after['projects'] or v['dept'] and v['dept'] not in after['depts']:
                    raise conflict('這個專案或部門已被改名或刪除，請重新選擇。')
            if t == 'projects':
                need(sum(upper(k) == upper(rid) for k in after[t]) == 1, f'專案編號 {rid} 已經存在。')
            if t == 'depts':
                need(sum(upper(k) == upper(rid) for k in after[t]) == 1, f'部門「{rid}」已經存在。')
        used = {(t, p[t[:-1]]) for p in after['parts'].values() if not p.get('gone') for t in ('projects', 'depts')}
        for t, rid, v in edits:
            if v is None and (t, rid) in used:
                raise conflict('還有零件歸屬在這個專案或部門，不能刪除。')
        for l in [*after['loans'].values(), *after['denied'].values()]:
            p = after['parts'].get(l['partId'])
            if not p or p.get('gone') and not l.get('ret') and not l.get('denied'):
                raise conflict('這個零件還有借還紀錄，不能刪除。')
        need(repeated_codes(after) <= repeated_codes(before), '產品編號重複了，請確認編號。')
        return edits, key, also

    def admin_account(self, me, account, v, old, after, also):
        if v is None:
            need(account != me, '不能刪除自己的帳號。')
            also.append(('delete from sessions where account=?', (account,)))
            return None
        only(v, ('account', 'name', 'password'), '管理員')
        need(v.get('account') == account and re.fullmatch(r'[A-Za-z0-9_.-]{1,60}', account) and is_text(v.get('name'), 60), '管理員的姓名或帳號不正確。')
        need(old or not any(upper(k) == upper(account) for k in after['admins']), f'帳號 {account} 已經存在。')
        if v.get('password') is not None:
            need(is_text(v['password'], 200) and len(v['password']) >= MIN_PASSWORD, f'密碼至少要 {MIN_PASSWORD} 個字。')
            also.append(('insert or replace into secrets values(?,?)', (account, hash_password(v['password']))))
            if account != me:
                also.append(('delete from sessions where account=?', (account,)))  # 改密碼後，原本登入的要重新登入
        else:  # 復原刪除的帳號時沒有密碼，沿用原本的
            need(old or self.con.execute('select 1 from secrets where account=?', (account,)).fetchone(), '請輸入密碼。')
        return {'account': account, 'name': v['name']}

    def visitor_edits(self, base, changes, names):
        """沒登入的人只能登記借用、修改或取消還沒領取的登記、登記歸還或取消歸還登記。庫存由後台計算。"""
        data = self.live()
        parts, edits, put, take = {}, [], [], []

        def part(pid):
            if pid not in parts:
                p = data['parts'].get(pid) if isinstance(pid, str) else None
                if not p or p.get('gone'):
                    raise conflict('這個零件已被刪除，請重新選擇。')
                parts[pid] = copy(p)
            return parts[pid]

        loans = [c for c in changes if c['t'] == 'loans']
        need(all(c['t'] in ('loans', 'parts') for c in changes) and loans, '請先登入管理員。')
        last = max([int(i[2:]) for t in ('loans', 'denied') for i in self.rows[t]] or [0])
        kept = None  # 修改登記時原本的那一筆
        for c in sorted(loans, key=lambda c: not c['old']):
            v, old = c.get('val'), None
            if c['old']:
                old = self.fresh(base, c)
                if not mine(old, names) or old.get('ret'):
                    raise conflict()
            if v is None:
                need(old and old.get('pending'), '只能取消還沒領取的登記。')
                put.append(old)
                edits.append(('loans', c['id'], None))
                continue
            need(isinstance(v, dict), '格式不正確。')
            if old and not old.get('pending'):
                now = {k: x for k, x in old.items() if k != 'back'}
                b = v.get('back')
                if b is not None:
                    if old.get('back'):
                        raise conflict()
                    check_back(b, False)
                    need(b.get('qty', 0) or any(a['qty'] for a in b.get('acc', [])), '請至少歸還 1 個零件或配件。')
                    fits_loan(b, old)
                    now['back'] = {**b, 'date': today()}
                elif not old.get('back'):
                    raise conflict()
                edits.append(('loans', c['id'], now))
                continue
            # 新的登記，或修改還沒領取的登記；修改後要重新等管理員接受
            need(v.get('ret') is None and v.get('back') is None, '格式不正確。')
            source = old or kept
            now = {'id': c['id'], 'partId': v.get('partId'), 'from': v.get('from'), 'qty': v.get('qty'), 'codes': v.get('codes'), 'acc': v.get('acc'),
                   'borrower': v.get('borrower'), 'borrowerUnit': v.get('borrowerUnit'), 'lender': '', 'lenderUnit': '',
                   'start': source['start'] if source else today(), 'due': v.get('due'), 'ret': None, 'pending': True}
            if old:
                kept = old
                need(now['partId'] == old['partId'], '格式不正確。')
                put.append(old)
            else:
                last += 1
                now['id'] = f'L-{last:04d}'
            check_loan(now)
            need(now['qty'] > 0, '借用數量至少要 1 個。')
            need(all(a['qty'] > 0 for a in now['acc']), '配件的數量不正確。')
            need(is_text(now['borrowerUnit'], 60), '請填寫借出者所屬單位。')
            s = date.fromisoformat(now['start'])
            limit = date(s.year + 1, s.month, 28 if (s.month, s.day) == (2, 29) else s.day).isoformat()
            need(today() <= now['due'] <= limit, '預計歸還日期要在今天到借出後一年之間。')
            take.append(now)
            edits.append(('loans', now['id'], now))
        for l in put:
            put_back(part(l['partId']), l)
        for l in take:
            take_out(part(l['partId']), l)
        return edits + [('parts', pid, p) for pid, p in parts.items()]

    def replace_all(self, me, data):
        """匯入：取代零件、專案、部門與借還紀錄。管理員帳號不變。先備份，出錯就完全不動。"""
        need(isinstance(data, dict), '檔案格式不正確。')
        new = {}
        for t in TABLES[:-1]:
            need(isinstance(data.get(t), list), '檔案格式不正確。')
            new[t] = {}
            for i, v in enumerate(data[t]):
                rid = v if t == 'depts' else v.get('code' if t == 'projects' else 'id') if isinstance(v, dict) else None
                need(is_text(rid, 60) and rid not in new[t], f'檔案裡的資料有重複或缺少編號（{t} 第 {i + 1} 筆）。')
                try:
                    check_record(t, rid, v)
                except Problem as e:
                    raise Problem(f'{rid}：{e.text}')
                new[t][rid] = v
        for t in ('loans', 'denied'):
            for rid, l in new[t].items():
                need(l['partId'] in new['parts'], f'{rid}：找不到這筆紀錄的零件。')
        wanted = {p for p in photo_refs(new)}
        have = {r[0] for r in self.con.execute('select id from photos')}
        need(wanted <= have, '有照片沒有上傳成功，請再匯入一次。')
        with self.lock:
            self.backup('before-import')
            edits = [(t, rid, None) for t in new for rid, r in self.rows[t].items() if r[2] is not None and rid not in new[t]]
            for t in new:
                # 照檔案裡的順序；零件是新的排前面，所以倒著放
                for rid in new[t]:
                    self.rows[t].pop(rid, None)
                edits += [(t, rid, new[t][rid]) for rid in (reversed(list(new[t])) if t == 'parts' else new[t])]
            self.save(edits)
            return self.state(me, [])

    # ----- 登入 -----
    def login(self, account, password):
        with self.lock:
            real = next((k for k, r in self.rows['admins'].items() if r[2] is not None and upper(k) == upper(account)), None)
            row = self.con.execute('select hash from secrets where account=?', (real or '',)).fetchone()
        ok = check_password(password, row[0] if row else NOBODY)
        if not real or not row or not ok:
            return None
        token = secrets.token_urlsafe(32)
        with self.lock:
            self.con.execute('insert into sessions values(?,?,?)', (hashlib.sha256(token.encode()).hexdigest(), real, time.time() + SESSION_HOURS * 3600))
        return token

    def who_is(self, token):
        if not token:
            return ''
        key = hashlib.sha256(token.encode()).hexdigest()
        with self.lock:
            row = self.con.execute('select account, until from sessions where token=?', (key,)).fetchone()
            now = time.time()
            if not row or row[1] < now or not (self.rows['admins'].get(row[0]) or [0, 0, None])[2]:
                return ''
            if row[1] < now + SESSION_HOURS * 3600 - 600:  # 有在使用就延長
                self.con.execute('update sessions set until=? where token=?', (now + SESSION_HOURS * 3600, key))
            return row[0]

    def logout(self, token):
        with self.lock:
            self.con.execute('delete from sessions where token=?', (hashlib.sha256(token.encode()).hexdigest(),))
            self.changed.notify_all()  # 同一個瀏覽器的其他分頁一起登出

    def set_password(self, account, password):
        with self.lock:
            edits = [] if (self.rows['admins'].get(account) or [0, 0, None])[2] else [('admins', account, {'account': account, 'name': '預設管理員' if account == 'admin' else account})]
            self.save(edits, None, [('insert or replace into secrets values(?,?)', (account, hash_password(password))), ('delete from sessions where account=?', (account,))])

    # ----- 照片 -----
    def add_photo(self, me, data):
        kind = 'image/jpeg' if data[:3] == b'\xff\xd8\xff' else 'image/png' if data[:8] == b'\x89PNG\r\n\x1a\n' else 'image/webp' if data[:4] == b'RIFF' and data[8:12] == b'WEBP' else ''
        need(kind, '照片只能是 JPG、PNG 或 WebP。')
        with self.lock:
            if not me:
                used = set(photo_refs(self.live()))
                loose = sum(r[0] not in used for r in self.con.execute('select id from photos'))
                if loose >= MAX_LOOSE_PHOTOS:
                    raise Problem('目前上傳的照片太多，請稍後再試，或請倉儲管理員處理。', 429)
            ref = 'img:' + secrets.token_hex(12)
            self.con.execute('insert into photos values(?,?,?,?)', (ref, kind, data, time.time()))
            return ref

    def photo(self, ref):
        with self.lock:
            return self.con.execute('select type, data from photos where id=?', (ref,)).fetchone()

    # ----- 維護 -----
    def tidy(self):
        with self.lock:
            now, used = time.time(), set(photo_refs(self.live()))
            junk = [(r[0],) for r in self.con.execute('select id from photos where made<?', (now - 86400,)) if r[0] not in used]
            self.con.executemany('delete from photos where id=?', junk)
            self.con.execute('delete from sessions where until<?', (now,))
            self.con.execute('delete from done where made<?', (now - 86400,))

    def backup(self, name='auto'):
        folder = self.folder / 'backups'
        folder.mkdir(exist_ok=True)
        with self.lock:
            to = sqlite3.connect(str(folder / f'{name}-{datetime.now():%Y%m%d-%H%M%S}.db'))
            try:
                self.con.backup(to)
            finally:
                to.close()
        for old in sorted(folder.glob(f'{name}-*.db'))[:-KEEP_BACKUPS]:
            old.unlink()

    def upkeep(self):
        """啟動時與每天各備份、清理一次。"""
        while True:
            try:
                done = sorted((self.folder / 'backups').glob('auto-*.db'))
                if not done or f'{date.today():%Y%m%d}' not in done[-1].name:
                    self.tidy()
                    self.backup()
            except Exception as e:  # 備份失敗不能讓網站停掉，但要看得到
                print('備份失敗：', e, flush=True)
            time.sleep(600)


def mine(l, names):
    return any(n in plain(l['borrower']) or any(plain(c) == n for c in l['codes']) for n in names)


def hidden(l):
    """別人借走的零件只留下計算「最快歸還」需要的內容；逾期的不給日期。"""
    late = l['due'] < ((l.get('back') or {}).get('date') or today())
    out = {'id': l['id'], 'partId': l['partId'], 'from': '', 'qty': l['qty'], 'codes': [], 'acc': [], 'borrower': '', 'borrowerUnit': '', 'lender': '', 'lenderUnit': '',
           'start': '', 'due': '' if late else l['due'], 'ret': None, 'pending': False}
    if l.get('back'):
        out['back'] = {}
    return out


def photo_refs(data):
    lists = [x['photos'] for p in data['parts'].values() for x in p['places']]
    for l in [*data['loans'].values(), *data['denied'].values()]:
        lists += [b['photos'] for b in (l.get('ret'), l.get('back')) if b]
    return [p for x in lists for p in x if isinstance(p, str)]


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'Warehouse'
    sys_version = ''
    timeout = 60
    store = None
    fails = {}  # 登入失敗的時間，用來擋連續猜密碼
    fails_lock = threading.Lock()

    def log_message(self, *args):
        pass

    def reply(self, status, data, kind='application/json; charset=utf-8', headers=()):
        body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        if not any(k == 'Cache-Control' for k, _ in headers):
            self.send_header('Cache-Control', 'no-store' if kind.startswith('application/json') else 'no-cache')
        for k, v in headers:
            self.send_header(k, v)
        if self.close_connection:
            self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

    def token(self):
        try:
            c = SimpleCookie(self.headers.get('Cookie', '')).get('warehouse')
            return c.value if c else ''
        except CookieError:
            return ''

    def run(self, work):
        try:
            work()
        except Problem as e:
            self.reply(e.status, {'error': e.text})
        except (ConnectionError, socket.timeout):
            self.close_connection = True
        except Exception as e:
            print(f'{datetime.now():%Y-%m-%d %H:%M:%S} 錯誤：{self.command} {urlsplit(self.path).path} {type(e).__name__}: {e}', flush=True)
            self.close_connection = True
            self.reply(500, {'error': '後台發生錯誤，這次沒有存下來。'})

    def do_GET(self):
        self.run(self.get)

    def do_POST(self):
        self.run(self.post)

    def get(self):
        url = urlsplit(self.path)
        if url.path in FILES:
            name, kind = FILES[url.path]
            return self.reply(200, (ROOT / name).read_bytes(), kind)
        if url.path == '/api/state':
            q = parse_qs(url.query)
            me = self.store.who_is(self.token())
            if 'wait' in q and q.get('v') == [str(self.store.version)] and q.get('me', ['']) == [me]:
                self.store.wait(int(q['v'][0]), self.token(), me)
                me = self.store.who_is(self.token())  # 等待期間可能已登出或帳號被刪除
            with self.store.lock:
                if q.get('v') == [str(self.store.version)] and q.get('me', ['']) == [me]:
                    return self.reply(200, {'same': True})
                state = self.store.state(me, q.get('who', [])[:10])
            return self.reply(200, state)
        if url.path.startswith('/photo/'):
            row = self.store.photo('img:' + url.path[7:])
            if row:
                return self.reply(200, row[1], row[0], [('Cache-Control', 'private, max-age=31536000, immutable')])
        self.reply(404, {'error': '找不到這個網址。'})

    def body(self, most):
        size = self.headers.get('Content-Length', '')
        if not size.isdigit() or int(size) > most:
            self.close_connection = True
            left = min(int(size), 2 * MAX_JSON) if size.isdigit() else 0
            while left > 0:  # 先收完再回覆，瀏覽器才收得到原因
                got = len(self.rfile.read(min(left, 65536)))
                left = left - got if got else 0
            raise Problem('內容太大或格式不正確。', 413)
        data = self.rfile.read(int(size))
        if len(data) != int(size):
            raise ConnectionError
        return data

    @staticmethod
    def parse(raw):
        try:
            data = json.loads(raw)
        except ValueError:
            raise Problem('格式不正確。')
        need(isinstance(data, dict), '格式不正確。')
        return data

    def post(self):
        path, token = urlsplit(self.path).path, self.token()
        raw = self.body(MAX_PHOTO if path == '/api/photos' else MAX_JSON if path in ('/api/change', '/api/import') else 10000)
        # 只接受從這個網站自己送出的要求，其他網站不能冒用已登入的身分
        origin = self.headers.get('Origin')
        if origin and urlsplit(origin).netloc != self.headers.get('Host') or self.headers.get('X-Warehouse') != '1':
            raise Problem('不允許的來源。', 403)
        me = self.store.who_is(token)
        if path == '/api/login':
            return self.login(self.parse(raw))
        if path == '/api/logout':
            if token:
                self.store.logout(token)
            return self.reply(200, {'ok': True}, headers=[('Set-Cookie', 'warehouse=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')])
        if path == '/api/change':
            d = self.parse(raw)
            if d.get('me', '') != me:  # 網頁以為還登入著，其實已逾時或換人
                raise Problem('登入已逾時，請重新登入。', 401)
            return self.reply(200, self.store.change(me, d))
        if path == '/api/photos':
            return self.reply(200, {'ref': self.store.add_photo(me, raw)})
        if path == '/api/import':
            d = self.parse(raw)
            if not me:
                raise Problem('請先登入管理員。', 401)
            return self.reply(200, self.store.replace_all(me, d.get('db')))
        self.reply(404, {'error': '找不到這個網址。'})

    def login(self, d):
        account, password = d.get('account'), d.get('password')
        need(is_text(account, 100) and is_text(password, 200), '帳號或密碼不正確。')
        now, ip = time.time(), self.client_address[0]
        with self.fails_lock:
            for k in [k for k, v in self.fails.items() if v[-1] < now - 300]:
                del self.fails[k]
            recent = [t for t in self.fails.get(ip, []) if t > now - 300]
            if len(recent) >= 10:
                raise Problem('登入失敗太多次，請 5 分鐘後再試。', 429)
            self.fails[ip] = recent + [now]  # 先算一次，成功再清掉，同時送很多次也擋得住
        token = self.store.login(account, password)
        if not token:
            raise Problem('帳號或密碼不正確。', 403)
        with self.fails_lock:
            self.fails.pop(ip, None)
        self.reply(200, {'ok': True}, headers=[('Set-Cookie', f'warehouse={token}; Path=/; HttpOnly; SameSite=Strict')])


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = os.name != 'nt'  # Windows 上打開會讓兩個程式同時佔用同一個連接埠


def lan_address():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('192.0.2.1', 9))  # 不會真的送出資料，只是問系統會用哪個位址
        return s.getsockname()[0]
    except OSError:
        return ''
    finally:
        s.close()


def main():
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, 'reconfigure'):
            s.reconfigure(encoding='utf-8', errors='replace')
    a = argparse.ArgumentParser(description='夢想倉庫後台')
    a.add_argument('--port', type=int, help='只使用這個連接埠；預設同時使用 80 和 8000')
    a.add_argument('--host', default='0.0.0.0', help='預設讓同一個網路的電腦與手機都能連；只給這台電腦用請填 127.0.0.1')
    a.add_argument('--data', default=str(ROOT / 'data'), help='資料存放的資料夾')
    a.add_argument('--reset-password', metavar='帳號', help='重設這個管理員的密碼後結束')
    o = a.parse_args()
    store = Store(o.data)
    account = o.reset_password
    if account:
        if not re.fullmatch(r'[A-Za-z0-9_.-]{1,60}', account):
            sys.exit('帳號只能使用英文、數字或 . _ -')
        known = [k for k, v in store.live()['admins'].items()]
        if known and account not in known:
            sys.exit(f'找不到帳號 {account}。目前的帳號：{"、".join(known)}')
    first = not account and not store.live()['admins']
    if not account:
        servers, error = [], None
        for port in [o.port] if o.port else PORTS:
            try:
                servers.append(Server((o.host, port), Handler))
            except OSError as e:
                error = e
        if not servers:
            sys.exit(f'無法使用連接埠 {o.port or "80 和 8000"}，後台可能已經在執行。也可以換一個：python server.py --port 8080\n（{error}）')
    if account or first:
        password = secrets.token_urlsafe(9)
        store.set_password(account or 'admin', password)
        print(f'\n管理員帳號：{account or "admin"}\n管理員密碼：{password}\n請記下來，只會顯示這一次。登入後可以在「管理員」頁改成自己的密碼。', flush=True)
    if account:
        return print('如果後台正在執行，不用重新啟動。' if known else '')
    Handler.store = store
    threading.Thread(target=store.upkeep, daemon=True).start()
    port = servers[0].server_address[1]
    tail = '' if port == 80 else f':{port}'
    print(f'\n夢想倉庫已啟動，請不要關閉這個視窗。\n這台電腦：http://localhost{tail}', flush=True)
    if o.host == '0.0.0.0' and lan_address():
        print(f'同一個網路的電腦或手機：http://{lan_address()}{tail}', flush=True)
    print(f'登記過名稱的電腦：http://{NAME}{tail}', flush=True)
    print('要停止請按 Ctrl+C', flush=True)
    try:
        for s in servers[1:]:
            threading.Thread(target=s.serve_forever, daemon=True).start()
        servers[0].serve_forever()
    except KeyboardInterrupt:
        print('已停止')


if __name__ == '__main__':
    main()
