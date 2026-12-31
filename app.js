const KEY = 'warehouse-prototype-v2';
const OLD_KEY = 'warehouse-prototype-v1';
// 從後台的網址打開時，資料存在後台；直接打開 index.html 檔案時是示範版，資料只存在這個瀏覽器
const online = location.protocol !== 'file:';
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// 上傳的照片存在 IndexedDB，資料裡只記「img:編號」；pics 是已載入的照片
const pics = new Map();
const src = p => typeof p !== 'string' ? samplePhoto(p) : online && p.startsWith('img:') ? 'photo/' + p.slice(4) : p.startsWith('img:') ? pics.get(p) || samplePhoto({ kind: 'box', label: '照片讀取中' }) : p;
const day = s => s.replaceAll('-', '/');

let savedText = localStorage.getItem(KEY); // 這個分頁最後讀到或存下的內容
let db = load();
let undoData = null;
let toastTimer;
let formPlaces = [];     // 目前表單中的位置與照片；歸還表單只用第一筆的照片
// 登入狀態只在這個分頁有效，存的是帳號；'1' 是只有一位管理員時的舊格式
let me = !online && sessionStorage.getItem('warehouse-admin') || '';
if (me === '1') me = DEMO_ADMIN.account;
const adminOf = account => db.admins.find(x => sameText(x.account, account));
let admin = !!me && db.admins.some(x => x.account === me);
let formCoded = false;    // 目前編輯的零件是否逐一編號
let formAcc = [];         // 零件表單中的配件
let lastSent = null;      // 剛送出的登記，按「再登記其他零件」時沿用姓名與單位
let nextBorrow = null;
let lastLent = null;      // 管理員上一筆借出的人名與單位，連續借出時可以沿用
let formSubmit = null;    // 目前表單的送出處理
let formLive = null;      // 填表期間資料有更新時要做的事
let lostAt = 0;           // 上次被借走的時間
let lost = 0;             // 填表期間選好的東西被借走幾次；有的話不能自動重送，要讓使用者確認
let backTo = null;        // 表單關閉後要重新打開的畫面（函式）
let here = null;          // 重新打開目前面板的函式，從這裡再開表單時可以回來
let dirty = false;        // 表單填過但還沒送出
const MANY = 10;           // 產品編號超過這個數量，才顯示搜尋與範圍勾選
const PAGE = 100;          // 管理列表一次顯示幾組，紀錄很多時才不會卡
const ui = { project: '', dept: '', tab: 'all', shown: PAGE, month: '' }; // month 是日曆顯示的月份，空字串代表本月

function load() {
  if (online) return { projects: [], depts: [], admins: [], parts: [], loans: [], denied: [] }; // 等後台回傳
  try {
    const now = JSON.parse(localStorage.getItem(KEY));
    if (now) return withProjects(now);
    const old = JSON.parse(localStorage.getItem(OLD_KEY));
    if (old) return withProjects(upgrade(old));
  } catch { /* 讀不到就用範例資料 */ }
  return sampleData();
}
// 舊資料沒有專案或部門清單，從零件用過的補上
function withProjects(data) {
  if (!data.projects) {
    const codes = new Set([...Object.keys(SAMPLE_PROJECTS), ...data.parts.map(p => p.project).filter(Boolean)]);
    data.projects = [...codes].map(code => ({ code, name: SAMPLE_PROJECTS[code] || '' }));
  }
  data.depts ??= [...new Set([...SAMPLE_DEPTS, ...data.parts.map(p => p.dept).filter(Boolean)])];
  data.admins ??= [{ ...DEMO_ADMIN }];
  data.denied ??= []; // 被拒絕的申請另外存，不影響庫存計算
  addCodes(data);
  for (const p of data.parts) p.acc ??= sampleAcc(p.name); // 加入配件功能之前存的零件
  for (const l of data.loans) {
    l.codes ??= [];
    l.acc ??= [];
    if (l.back) l.back.codes ??= l.codes.slice(0, l.back.qty);
  }
  return data;
}
// 加入產品編號之前存的範例零件沒有 coded，補上編號；數量與借還紀錄不變
function addCodes(data) {
  const sample = { '伺服馬達 400W': 'SM400', '工業相機 500 萬畫素': 'CAM5M', 'PLC 主機模組': 'PLC' };
  for (const p of data.parts) {
    if (p.coded !== undefined || !Object.hasOwn(sample, p.name)) continue;
    let n = 0;
    const next = qty => Array.from({ length: qty }, () => `${sample[p.name]}-${String(++n).padStart(3, '0')}`);
    p.coded = true;
    for (const l of data.loans) if (l.partId === p.id && !l.ret) l.codes = next(l.qty);
    for (const x of p.places) x.codes = next(x.qty);
  }
}
// 把第一版（單一位置、單張照片）的測試資料轉成新格式
function upgrade(old) {
  const loans = old.loans.map(({ ret, ...l }) => ({
    ...l, from: old.parts.find(p => p.id === l.partId).place,
    ret: ret && { receiver: ret.receiver, place: ret.place, date: ret.date, photos: [ret.photo] },
  }));
  const parts = old.parts.map(({ qty, place, photo, ...p }) => {
    const out = loans.filter(l => l.partId === p.id && !l.ret).reduce((n, l) => n + l.qty, 0);
    return { ...p, places: [{ place, qty: qty - out, photos: [photo] }] };
  });
  return { parts, loans };
}
function save() {
  const text = JSON.stringify(db);
  try { localStorage.setItem(KEY, text); savedText = text; return true; } catch { return false; }
}
// 其他分頁改過資料就重新讀取；每次操作前都會檢查，才不會用舊資料蓋掉新的。有更新時傳回 true
function sync() {
  if (online) return false; // 由 pull 定時更新，送出時後台會檢查是不是最新的
  const text = localStorage.getItem(KEY);
  if (!text || text === savedText) return false;
  savedText = text;
  const old = db;
  db = load();
  undoData = null;
  $('toast').hidden = true;
  if (admin && !adminOf(me)) { actions.logout(); return true; } // 帳號已在其他分頁刪除
  render();
  news(old);
  formLive?.();
  if ($('dlg').open && !formSubmit) here?.(); // 正在看的明細一起更新；填到一半的表單送出時才檢查
  loadPhotos().catch(() => {});
  return true;
}
// 詢問視窗開著時收不到其他分頁的更新，所以回答後要再同步一次
function sure(text) {
  const yes = confirm(text);
  sync();
  return yes;
}
// 所有資料異動都走這裡，才能統一提供「復原」。存好之後才執行 after，參數是有沒有存成功
function change(message, fn, undo = true, after = () => {}) {
  if (online) return void push(message, fn, undo, after);
  undoData = JSON.stringify(db);
  fn();
  const saved = save();
  render();
  toast(saved ? message : message + '（瀏覽器空間不足，重新整理後會遺失）', undo);
  after(saved);
}
const unsaved = saved => saved ? '' : '<p class="err">瀏覽器空間不足，這筆登記沒有存下來，請直接告訴倉儲管理員。</p>';

/* ---------- 後台 ---------- */
let ver = -1;             // 目前畫面是後台的第幾版資料
let askedFor = '';           // 目前的資料是用哪個姓名查詢的（沒登入時，後台只給符合的紀錄）
let busy = false;         // 正在送出，先不接受其他操作
let retries = 0;
async function api(path, body, signal) {
  const raw = body instanceof Blob;
  const r = await fetch('api/' + path, body === undefined ? { signal } : { method: 'POST', headers: { 'X-Warehouse': '1', 'Content-Type': raw ? body.type : 'application/json' }, body: raw ? body : JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error(data.error), { status: r.status });
  return data;
}
const whoNow = () => [$('back-q').value.trim(), lastSent?.borrower || ''].filter(Boolean);
// 換上後台的資料；登入狀態不同時（逾時、在其他分頁登入或登出）一起更新
function take(state, q) {
  if (state.v < ver) return; // 比較慢回來的舊資料
  const first = ver < 0;
  ver = state.v;
  askedFor = q;
  db = state.db;
  if (state.me === me) return;
  if (me && !state.me) history.replaceState(null, '', '#find');
  setAdmin(state.me);
  if (!state.me && !first) toast('已登出，需要時請重新登入');
}
let offline = false, epoch = 0, waiting = null, wakeUp = () => {};
const nap = ms => new Promise(ok => { const t = setTimeout(ok, ms); wakeUp = () => { clearTimeout(t); ok(); }; });
// 登入身分、查詢的姓名或資料剛變過：正在等的那次作廢，馬上重新開始
function wake() { epoch++; waiting?.abort(); wakeUp(); }
// 向後台要最新的資料。hold 是沒有更新時先等著，一有人存檔後台就會回覆；force 是不管版本有沒有變都重新取得
async function pull(force, hold) {
  const q = $('back-q').value.trim(), same = !force && ver >= 0 && (admin || q === askedFor), mark = epoch, stop = new AbortController();
  const late = setTimeout(() => stop.abort(), 40000); // 網路斷了卻沒有回報時，不要一直等
  if (hold) waiting = stop;
  try {
    const p = new URLSearchParams(same ? { v: ver, me } : {});
    if (same && hold && !offline) p.set('wait', 1); // 剛恢復連線時要馬上回覆，才能收起提示
    for (const w of whoNow()) p.append('who', w);
    const state = await api('state?' + p, undefined, stop.signal);
    if (offline) { offline = false; $('offline').hidden = true; }
    if (mark !== epoch || busy || !admin && q !== $('back-q').value.trim()) return 'again';
    if (state.same) return 'same';
    if (state.v < ver) { ver = -1; return 'again'; } // 後台換成較舊的備份：重新取得全部資料
    const old = db, known = ver >= 0 && state.me === me;
    take(state, q);
    render();
    if (known) { news(old); formLive?.(); }
    if ($('dlg').open && !formSubmit) here?.(); // 正在看的明細一起更新；填到一半的表單送出時才檢查
    return 'new';
  } catch {
    if (mark !== epoch) return 'again';
    offline = true;
    $('offline').hidden = false;
    return 'fail';
  } finally { clearTimeout(late); }
}
async function listen() {
  for (;;) {
    const t = Date.now(), got = busy ? 'again' : await pull(false, !document.hidden);
    // 分頁在背景時改成定時查詢，才不會佔住連線；後台沒有等就回覆時也放慢
    await nap(got === 'fail' ? 3000 : got === 'again' ? 100 : document.hidden ? 10000 : got === 'same' && Date.now() - t < 1000 ? 4000 : 50);
  }
}
// 兩份資料差在哪幾筆；old 是修改前有沒有這一筆
const keyOf = { projects: x => x.code, depts: x => x, parts: x => x.id, loans: x => x.id, denied: x => x.id, admins: x => x.account };
function diff(from, to) {
  const list = [];
  for (const [t, key] of Object.entries(keyOf)) {
    const a = new Map(from[t].map(x => [key(x), x])), b = new Map(to[t].map(x => [key(x), x]));
    for (const id of a.keys()) if (!b.has(id)) list.push({ t, id, old: true, val: null });
    for (const [id, val] of b) if (JSON.stringify(a.get(id)) !== JSON.stringify(val)) list.push({ t, id, old: a.has(id), val });
  }
  return list;
}
// 送出修改。沒收到回應時用同一個 key 再送一次，後台不會重複登記
async function post(changes, v) {
  const names = changes.map(c => c.val?.borrower).filter(Boolean), q = $('back-q').value.trim();
  const body = { v, me, who: [...new Set([...whoNow(), ...names])].slice(0, 10), changes, key: Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(36)).join('-') };
  busy = true;
  document.body.classList.add('busy');
  try {
    const state = await api('change', body).catch(async e => {
      if (e.status) throw e;
      await new Promise(ok => setTimeout(ok, 1000));
      return api('change', body);
    });
    take(state, q);
    return state;
  } finally {
    busy = false;
    wake();
    document.body.classList.remove('busy');
  }
}
async function push(message, fn, undo, after) {
  const before = JSON.stringify(db), v = ver;
  fn();
  const old = JSON.parse(before), changes = diff(old, db), back = diff(db, old);
  db = old; // 後台存好之前，畫面維持原樣
  try {
    const state = changes.length ? await post(changes, v) : { v };
    retries = 0;
    undoData = undo && back.length ? { changes: back, v: state.v } : null;
    render();
    toast(message, undoData);
    after(true);
  } catch (e) {
    const form = formSubmit && $('dlg').open && $('dlg-body').querySelector('form');
    if (e.status === 409) { // 別人剛改過：換上最新的資料，表單再檢查一次；還是不行就請使用者重新確認
      const had = lost;
      await pull(true);
      if (lost !== had) { retries = 0; return; } // 表單已說明哪些被借走了
      if (form?.isConnected && formSubmit && retries < 2) { retries++; return form.requestSubmit(); }
    }
    retries = 0;
    if (!e.status) console.error(e);
    const text = e.status ? e.message : '連不上後台，無法確認有沒有存下來。請等連線恢復後，先查看紀錄再決定要不要重新送出。';
    form?.isConnected && formSubmit ? wrong(text) : toast(text);
    if (e.status === 401) pull(true);
  }
}
async function undoOnline() {
  const { changes, v } = undoData;
  undoData = null;
  try {
    await post(changes, v);
    shut();
    render();
    toast('已復原');
  } catch (e) {
    await pull(true);
    toast(e.status === 409 ? '這筆資料之後又有異動，不能復原' : e.status ? e.message : '連不上後台，沒有復原');
  }
}

// 管理員開著網頁時，別人剛送出的借用申請或歸還登記顯示在最上方，處理完就消失
let fresh = { ask: [], back: [] }; // 還沒看過的紀錄編號
const NEWS = { ask: ['借用申請', l => isAsk(l)], back: ['歸還登記', l => l.back] };
function news(old) {
  if (!admin) return;
  const had = new Map(old.loans.map(l => [l.id, l]));
  for (const [k, [, ok]] of Object.entries(NEWS)) fresh[k].push(...db.loans.filter(l => ok(l) && !(had.has(l.id) && ok(had.get(l.id)))).map(l => l.id));
  drawNews();
}
let newsText = '';
function drawNews() {
  const lines = Object.entries(NEWS).map(([k, [name, ok]]) => {
    const list = db.loans.filter(l => fresh[k].includes(l.id) && ok(l));
    fresh[k] = list.map(l => l.id);
    if (!list.length || !admin) return '';
    const who = [...new Set(list.map(l => l.borrower))], what = [...new Set(list.map(l => part(l.partId).name))];
    return `<div><span>新的${name}：<strong>${esc(who.slice(0, 3).join('、'))}${who.length > 3 ? ` 等 ${who.length} 人` : ''}</strong>，${esc(what.slice(0, 2).join('、'))}${what.length > 2 ? ` 等 ${what.length} 項` : ''}</span><button data-act="see" data-v="${k}">查看</button><button data-act="seen" data-v="${k}" aria-label="關閉這則${name}提醒">關閉</button></div>`;
  }).join('');
  if (newsText !== lines) $('news').innerHTML = newsText = lines;
  $('news').hidden = !lines;
}

/* ---------- 匯出與匯入 ---------- */
const readUrl = blob => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = fail; r.readAsDataURL(blob); });
const withPhotos = (data, fn) => { for (const x of photoLists(data)) x.photos = x.photos.map(fn).filter(Boolean); };
// 把零件、專案、部門、借還紀錄和照片存成一個檔案；不含管理員帳號與密碼
async function exportData() {
  const { admins, ...data } = JSON.parse(JSON.stringify(db)), photos = {};
  let lost = 0;
  for (const ref of new Set(photoLists(data).flatMap(x => x.photos).filter(p => typeof p === 'string' && p.startsWith('img:')))) {
    try {
      const url = online ? await fetch(src(ref)).then(r => { if (!r.ok) throw r; return r.blob(); }).then(readUrl) : pics.get(ref) || await withPics('readonly', t => t.get(ref));
      if (url) photos[ref] = url; else lost++;
    } catch { lost++; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ type: 'moonshine-warehouse', made: new Date().toISOString(), db: data, photos })], { type: 'application/json' }));
  a.download = `夢想倉庫資料-${isoDay()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  toast(`已匯出 ${live().length} 項零件、${data.loans.length} 筆借還紀錄${lost ? `；有 ${lost} 張照片讀不到，沒有匯出` : ''}`);
}
async function importData(file) {
  let made;
  try { made = JSON.parse(await file.text()); } catch { /* 下面會提示 */ }
  if (made?.type !== 'moonshine-warehouse' || !Array.isArray(made.db?.parts) || !Array.isArray(made.db?.loans)) return toast('這不是從夢想倉庫匯出的檔案');
  const { admins, ...data } = withProjects(made.db);
  if (!confirm(`確定要匯入這個檔案嗎？\n\n檔案內容：${data.parts.filter(p => !p.gone).length} 項零件、${data.loans.length} 筆借還紀錄\n目前後台：${live().length} 項零件、${db.loans.length} 筆借還紀錄\n\n後台目前的零件、專案、部門和借還紀錄會被檔案內容取代（取代前會自動備份），管理員帳號不變。`)) return;
  busy = true;
  document.body.classList.add('busy');
  try {
    const refs = new Map(), all = [...new Set(photoLists(data).flatMap(x => x.photos).filter(p => typeof p === 'string'))];
    for (const [i, p] of all.entries()) {
      toast(`正在匯入照片 ${i + 1}／${all.length}，請不要關閉網頁`);
      const url = p.startsWith('data:') ? p : Object.hasOwn(made.photos || {}, p) && made.photos[p];
      if (url) refs.set(p, (await api('photos', urlBlob(url))).ref);
    }
    withPhotos(data, p => typeof p === 'string' ? refs.get(p) : p);
    take(await api('import', { db: data }), '');
    undoData = null;
    render();
    toast(`已匯入 ${live().length} 項零件、${db.loans.length} 筆借還紀錄${refs.size < all.length ? `；檔案裡少了 ${all.length - refs.size} 張照片` : ''}`);
  } catch (e) {
    toast(e.status ? `沒有匯入，後台的資料沒有變動。${e.message}` : '連不上後台，請確認後再匯入一次');
  } finally {
    busy = false;
    wake();
    document.body.classList.remove('busy');
  }
}
function urlBlob(url) {
  const [head, text] = url.split(','), raw = atob(text);
  return new Blob([Uint8Array.from(raw, c => c.charCodeAt(0))], { type: head.slice(5).split(';')[0] });
}

/* ---------- 照片儲存 ---------- */
// 瀏覽器不支援或空間不足時會失敗，呼叫的地方就改把照片直接存在資料裡
const picStore = new Promise((ok, fail) => {
  const q = indexedDB.open('warehouse-photos', 1);
  q.onupgradeneeded = () => q.result.createObjectStore('photos');
  q.onsuccess = () => ok(q.result);
  q.onerror = fail;
});
picStore.catch(() => {});
async function withPics(mode, fn) {
  const tx = (await picStore).transaction('photos', mode), out = fn(tx.objectStore('photos'));
  await new Promise((ok, fail) => { tx.oncomplete = ok; tx.onerror = tx.onabort = fail; });
  return out?.result;
}
async function keepPhoto(url) {
  if (online) return (await api('photos', urlBlob(url))).ref;
  const ref = `img:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  try { await withPics('readwrite', t => t.put(url, ref)); } catch { return url; }
  pics.set(ref, url);
  return ref;
}
const photoLists = data => [...data.parts.flatMap(p => p.places), ...data.loans.flatMap(l => [l.ret, l.back])].filter(x => x?.photos);
async function loadPhotos() {
  const need = photoLists(db).flatMap(x => x.photos).filter(p => typeof p === 'string' && p.startsWith('img:') && !pics.has(p));
  if (!need.length) return;
  await Promise.all(need.map(async ref => {
    const url = await withPics('readonly', t => t.get(ref));
    if (url) pics.set(ref, url);
  }));
  render();
  if ($('dlg').open && !formSubmit) here?.();
}
// 開啟網頁時：載入照片、把舊資料裡的照片搬過來、清掉一天前就沒有用到的照片
async function startPhotos() {
  if (online) return;
  await loadPhotos();
  const moved = new Map();
  for (const p of photoLists(db).flatMap(x => x.photos)) {
    if (typeof p === 'string' && p.startsWith('data:') && !moved.has(p)) moved.set(p, await keepPhoto(p));
  }
  if (moved.size) {
    for (const x of photoLists(db)) x.photos = x.photos.map(p => moved.get(p) || p);
    save();
  }
  const used = JSON.stringify(db), old = Date.now() - 864e5;
  const keys = await withPics('readonly', t => t.getAllKeys());
  const junk = keys.filter(k => +k.slice(4).split('-')[0] < old && !used.includes(k));
  if (junk.length) await withPics('readwrite', t => { junk.forEach(k => t.delete(k)); });
}

/* ---------- 計算 ---------- */
const part = id => db.parts.find(p => p.id === id);
const loanOf = id => db.loans.find(l => l.id === id);
// 刪除的零件若有借還紀錄會留著（gone），只在紀錄裡出現
const live = () => db.parts.filter(p => !p.gone);
// 還沒結束的紀錄，包含待交付
const openLoans = id => db.loans.filter(l => l.partId === id && !l.ret);
const sumQty = list => list.reduce((n, l) => n + l.qty, 0);
const lent = id => sumQty(openLoans(id).filter(l => !l.pending));
const held = id => sumQty(openLoans(id).filter(l => l.pending)); // 待交付：已保留，還沒借出
// 借出中的零件最快什麼時候會回來；沒有借出時傳回空字串。逾期的不知道何時會還，有其他人借的就看其他人的日期
function soonest(id) {
  const out = openLoans(id).filter(l => !l.pending && l.qty);
  if (!out.length) return '';
  if (out.some(l => l.back)) return '已登記歸還，待確認';
  const due = out.filter(l => !isLate(l)).map(l => l.due).sort()[0];
  return !due ? (admin ? '逾期未還，' : '') + '時間未定' : due === isoDay() ? '今天' : day(due);
}
const soonLine = id => soonest(id) && `<small class="soon">最快歸還：${soonest(id)}</small>`;
const free = p => p.places.reduce((n, x) => n + x.qty, 0); // 各位置的在庫合計
const total = p => free(p) + lent(p.id) + held(p.id);
const spot = (p, name) => p.places.find(x => x.place === name);
const codesOf = p => p.places.flatMap(x => x.codes || []); // 在庫的產品編號
const byCode = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const cutCode = c => /^(.*?)(\d{1,15})$/.exec(c) || [c, c, '']; // [編號, 前面的文字, 最後的數字]
// 連號 3 個以上合併成一段，傳回 [{ text, codes }]：SM400-001～100
function codeRuns(list) {
  const runs = [];
  for (const c of [...list].sort(byCode)) {
    const run = runs.at(-1), [, pre, num] = cutCode(run?.at(-1) || '');
    run && num && c === pre + String(+num + 1).padStart(num.length, '0') ? run.push(c) : runs.push([c]);
  }
  return runs.flatMap(r => r.length > 2 ? [{ text: `${r[0]}～${cutCode(r.at(-1))[2]}`, codes: r }] : r.map(c => ({ text: c, codes: [c] })));
}
const runText = runs => runs.map(r => r.text).join('、');
const shortCodes = list => { const runs = codeRuns(list); return runText(runs.slice(0, 3)) + (runs.length > 3 ? ` 等 ${list.length} 個` : ''); };
// 明細用：段數太多時先收起來，點一下才展開
function codesHtml(list) {
  const runs = codeRuns(list), n = list.length > MANY ? `（共 ${list.length} 個）` : '';
  if (runs.length <= 8) return esc(runText(runs)) + n;
  return `<details class="codes-more"><summary>${esc(runText(runs.slice(0, 5)))}… 共 ${list.length} 個，<u>顯示全部</u></summary><div>${esc(runText(runs))}</div></details>`;
}
const names = p => p.places.map(x => x.place).join(' ');
// 把數量放回某個位置；位置不存在就新增
function putBack(p, place, qty, photos = [], codes = []) {
  if (!qty) return; // 只還配件
  const x = spot(p, place);
  if (!x) return p.places.push({ place, qty, photos, codes });
  x.qty += qty;
  x.codes = [...(x.codes || []), ...codes].sort(byCode);
}
// back 是借用的人登記的歸還，管理員確認前仍算借出；逾期只算到登記歸還那天
// 配件的在庫數量記在零件上，不分存放位置
function moveAcc(p, list, sign) {
  for (const { name, qty } of list || []) {
    const a = p.acc.find(x => x.name === name);
    if (a) a.qty += sign * qty; else p.acc.push({ name, qty });
  }
}
const accText = list => (list || []).filter(a => a.qty).map(a => `${a.name} ×${a.qty}`).join('、');
const accLine = l => accText(l.acc) ? `<br>配件：${esc(accText(l.acc))}` : '';
const accOut = (id, name) => openLoans(id).reduce((n, l) => n + (l.acc?.find(a => a.name === name)?.qty || 0), 0);
const amount = l => l.qty ? `${l.qty} 個` : '只剩配件'; // 零件先還、配件還沒還
// 同一個借出者在同一天借出的，算同一張單
const clean = v => v.replace(/[\u200b\u200e\u200f\u2060\ufeff]/g, '').trim(); // 從聊天軟體或網頁複製的文字會夾帶看不見的字元
const plain = v => clean(String(v || '')).normalize('NFKC').toLowerCase().replace(/\s/g, '');
// 「A區01架」和「A 區 01 架」是同一個位置，沿用零件上原本的寫法
const samePlace = (p, v) => (spot(p, v) || p.places.find(x => plain(x.place) === plain(v)))?.place || v;
const plainUnit = v => plain(v).replace(/(.)(部門|部|課|組|處|室|科|中心)$/, '$1'); // 「研發」和「研發部」當作同一個單位
const slipKey = l => [plain(l.borrower), plainUnit(l.borrowerUnit), l.start].join('|');
const kinds = list => new Set(list.map(l => l.partId)).size; // 一張單有幾項零件；同一項分位置或分批歸還會有多筆
const sameSlip = l => db.loans.filter(x => slipKey(x) === slipKey(l));
const countSlips = list => new Set(list.map(slipKey)).size;
function groupSlips(list, keyOf = slipKey) {
  const map = new Map();
  for (const x of list) map.has(keyOf(x)) ? map.get(keyOf(x)).push(x) : map.set(keyOf(x), [x]);
  return [...map.values()];
}
// 申請的三個階段：申請中（isAsk）→ 接受後有 plan，記錄預計交付時間與地點（isReady）→ 確認交付後才算借出
const isAsk = l => l.pending && !l.plan;
const isReady = l => l.pending && !!l.plan;
const planTime = l => `${day(l.plan.time.slice(0, 10))} ${l.plan.time.slice(11, 16)}`;
const isLate = l => !l.ret && !l.pending && !l.denied && l.due < (l.back?.date || isoDay());
const nextId = (list, prefix) => prefix + String(Math.max(0, ...list.map(x => +x.id.slice(2))) + 1).padStart(4, '0');
const NONE = '不歸屬'; // 只用在畫面上；資料存空字串，所以不會出現在分類清單，也搜尋不到
const uniq = key => [...new Set(live().map(p => p[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
const OTHER = '__other'; // 下拉選單的「其他」
const upper = v => v.normalize('NFKC').toUpperCase(); // 全形與半形、大小寫視為相同
const sameText = (a, b) => upper(a) === upper(b);
const projectName = code => db.projects.find(x => x.code === code)?.name || '';
const projectExists = code => db.projects.some(x => x.code === code);
const projectText = code => `${code} ${projectName(code)}`.trim();
const owner = p => [p.project, p.dept].filter(Boolean).join('・'); // 不歸屬的那一項不顯示
const projectHas = (q, code) => !!code && has(q, code, projectName(code));
// 每個關鍵字都要符合；不分大小寫、全形半形，也忽略內容裡的空格
const has = (q, ...fields) => {
  if (!q) return true;
  const text = fields.map(plain).join('|'), bare = v => v.replace(/[-_\u2010-\u2015\u2212]/g, ''); // 打「PRJ2601」也找得到 PRJ-2601
  return q.split(/\s+/).map(plain).every(w => text.includes(w) || (bare(w) && bare(text).includes(bare(w))));
};

function partStatus(p) {
  const loans = openLoans(p.id);
  if (loans.some(isLate)) return ['late', '有逾期未還'];
  if (loans.some(l => l.back)) return ['wait', '待確認歸還'];
  if (held(p.id)) return ['wait', `${loans.some(isAsk) ? '申請中' : '待交付'} ${held(p.id)}`];
  if (loans.length) return ['out', lent(p.id) ? `借出 ${lent(p.id)}` : '配件借出中'];
  return ['in', '全數在庫'];
}
function loanStatus(l) {
  if (!l) return ['in', '在庫'];
  if (l.denied) return ['late', '申請拒絕'];
  if (l.pending) {
    const name = l.plan ? '已接受・待交付' : '申請中';
    return l.due < isoDay() ? ['late', name + '・已過歸還日'] : ['wait', name];
  }
  if (l.ret) return ['done', '已歸還'];
  if (l.back) return ['wait', '待確認歸還'];
  if (isLate(l)) return ['late', `逾期 ${Math.round((Date.parse(isoDay()) - Date.parse(l.due)) / 864e5)} 天`];
  return ['out', l.due === isoDay() ? '今天到期' : '借出中'];
}
const badge = ([c, t]) => `<span class="st ${c}">${t}</span>`;
// ref 指向一組照片：「零件編號|位置」或借用編號
function photosOf(ref) {
  if (ref.startsWith('L-')) { const l = loanOf(ref); return (l?.ret || l?.back)?.photos || []; }
  const p = part(ref.split('|')[0]);
  return p && spot(p, ref.slice(ref.indexOf('|') + 1))?.photos || [];
}
function thumb(ref, text, at) {
  const list = photosOf(ref);
  if (!list.length) return '<span class="nopic">無照片</span>';
  return `<button type="button" class="pic" data-act="zoom" data-ref="${esc(ref)}" data-at="${at || 0}" data-text="${esc(text)}" aria-label="放大照片：${esc(text)}"><img src="${esc(src(list[at || 0]))}" alt="">${at === undefined && list.length > 1 ? `<i>${list.length} 張</i>` : ''}</button>`;
}
const placeCell = (ref, place, note = '') => `<div class="place">${thumb(ref, place)}<span>${esc(place)}${note}</span></div>`;

// 倉庫還是空的時候
const noParts = () => `<div class="empty"><p>還沒有零件</p>${admin ? '<button class="main" data-act="add">新增零件</button>' : ''}</div>`;

/* ---------- 找零件 ---------- */
function renderFind() {
  const pq = $('project-q').value.trim(), q = $('find-q').value.trim();
  if (ui.project && !uniq('project').includes(ui.project)) ui.project = '';
  if (ui.dept && !uniq('dept').includes(ui.dept)) ui.dept = '';
  const inProject = p => ui.project ? p.project === ui.project : !pq || projectHas(pq, p.project);
  const inDept = p => !ui.dept || p.dept === ui.dept;
  const found = live().filter(p => has(q, p.name, p.id, names(p), p.project, projectName(p.project), p.dept, codesOf(p).join(' '), admin ? openLoans(p.id).flatMap(l => l.codes || []).join(' ') : '', p.acc.map(a => a.name).join(' ')));
  // 每組的數字會依另一組的選擇計算，點下去就是看到的零件數
  const draw = (key, all, values, pool, sub) => {
    const item = (v, name, note, n) => `<button data-act="group" data-key="${key}" data-v="${esc(v)}" aria-pressed="${ui[key] === v}"><span>${esc(name)}</span>${note ? `<small>${esc(note)}</small>` : ''}<b>${n} 項</b></button>`;
    $(key + '-groups').innerHTML = values.length ? item('', all, '', pool.length) + values.map(v => item(v, v, sub(v), pool.filter(p => p[key] === v).length)).join('') : `<p class="none">${key === 'dept' ? '目前沒有零件歸屬部門' : pq ? '找不到符合的專案' : '目前沒有零件歸屬專案'}</p>`;
  };
  draw('project', pq ? '全部符合的專案' : '全部專案', uniq('project').filter(v => !pq || projectHas(pq, v)), found.filter(p => inDept(p) && (!pq || projectHas(pq, p.project))), projectName);
  draw('dept', '全部部門', uniq('dept'), found.filter(inProject), () => '');
  const picked = [ui.project ? projectText(ui.project) : pq && `專案符合「${pq}」`, ui.dept].filter(Boolean);
  $('group-title').textContent = picked.join('・') || '全部零件';
  const list = found.filter(p => inProject(p) && inDept(p));
  // 卡片顯示還有庫存的位置，才不會走到已經空的架子
  $('cards').innerHTML = list.map(p => [p, free(p) ? p.places.filter(x => x.qty) : p.places]).map(([p, at]) => `<button class="card" data-act="${admin ? 'detail' : 'borrow'}" data-id="${p.id}" ${admin || free(p) ? '' : 'disabled'}>
    <img src="${esc(src(at[0].photos[0] || { kind: 'box', label: '無照片' }))}" alt="所在位置照片">
    <div><strong>${esc(p.name)}</strong><span>${esc(at[0].place)}${at.length > 1 ? ` 等 ${at.length} 處` : ''}</span><small>${esc(owner(p))}</small>${soonLine(p.id)}${accText(p.acc) ? '<small class="tag">有配件可選</small>' : ''}
    <span class="qty"><span>可借 <b>${free(p)}</b>${admin ? '／' + total(p) : ''}</span>${badge(admin ? partStatus(p) : free(p) ? ['in', '可登記'] : ['done', '已全數借出'])}</span></div></button>`).join('') || (live().length ? '' : noParts()) ||
    `<div class="empty"><p>${picked.length ? '這個分類裡' : ''}找不到符合的零件</p>${picked.length ? `<button data-act="everything">${q ? '改搜尋全部零件' : '顯示全部零件'}</button>` : ''}</div>`;
}

const backText = b => [b.qty && `${b.qty} 個`, accText(b.acc)].filter(Boolean).join('、');
/* ---------- 登記歸還 ---------- */
const canReturn = l => !l.ret && !l.pending && !l.back && !l.denied;
let askTimer;
const askBack = () => { clearTimeout(askTimer); askTimer = setTimeout(wake, 250); }; // 停止打字後才向後台查詢
// 輸入姓名（可以只打一部分）或完整產品編號才顯示；被拒絕的申請保留 30 天
function renderBack() {
  if (online && askedFor !== $('back-q').value.trim()) askBack();
  const q = plain($('back-q').value), mine = l => plain(l.borrower).includes(q);
  const list = !q ? [] : [...db.loans, ...db.denied.filter(l => l.denied >= isoDay(-30))].filter(l => !l.ret && (mine(l) || (l.codes || []).some(c => plain(c) === q))).sort((a, b) => a.due.localeCompare(b.due));
  const item = l => `<div class="loan"><div><strong>${esc(part(l.partId).name)}</strong><span>${amount(l)} ${badge(loanStatus(l))}</span>
    <small>預計 ${day(l.due)} 歸還・取自 ${esc(l.from)}${codeLine(l)}${accLine(l)}</small></div>
    ${l.denied ? `<small>管理員在 ${day(l.denied)} 拒絕了這筆申請，零件沒有保留。需要的話請重新登記。</small>`
    : l.pending ? `${l.plan ? `<div class="plan">預計交付時間：<strong>${planTime(l)}</strong><br>交付地點：<strong>${esc(l.plan.place)}</strong></div>` : '<small>等待倉儲管理員審核，接受後這裡會顯示交付時間和地點。</small>'}<div class="acts"><button data-act="modify" data-id="${l.id}">修改</button><button class="danger" data-act="cancel" data-id="${l.id}">取消登記</button></div>`
    : l.back ? `<small>已登記歸還 ${esc(backText(l.back))}，請把零件交給倉儲管理員確認。</small><div class="acts"><button data-act="unback" data-id="${l.id}">取消歸還登記</button></div>`
    : `<div class="acts"><button class="main" data-act="return" data-id="${l.id}">登記歸還</button></div>`}</div>`;
  $('back-rows').innerHTML = groupSlips(list).map(g => {
    const n = g.filter(canReturn).length;
    return `<section class="slip"><h2>${esc(withUnit(g[0].borrower, g[0].borrowerUnit))}</h2><p>${day(g[0].start)} 的借用單，${mine(g[0]) ? `目前 ${kinds(g)} 項` : '只顯示這個產品編號的項目'}</p>${n > 1 && mine(g[0]) ? `<div class="acts"><button class="main" data-act="return-all" data-id="${g.find(canReturn).id}">整張登記歸還（${kinds(g.filter(canReturn))} 項）</button></div>` : ''}${g.map(item).join('')}</section>`;
  }).join('') || (q && online && askedFor !== $('back-q').value.trim() ? '<div class="empty"><p>查詢中…</p></div>' : q ? '<div class="empty"><p>目前沒有申請或借出中的紀錄。如果應該要有，請確認姓名，或輸入完整的產品編號。</p></div>' : '');
}

/* ---------- 管理 ---------- */
const TABS = {
  all: ['全部', () => true],
  in: ['在庫', l => !l],
  ask: ['申請中', l => l && isAsk(l)],
  wait: ['待交付', l => l && isReady(l)],
  back: ['待確認歸還', l => l && l.back],
  out: ['借出中', l => l && !l.ret && !l.pending && !l.denied],
  late: ['逾期', l => l && isLate(l)],
  done: ['已歸還', l => l && l.ret],
  denied: ['已拒絕', l => l && l.denied],
};
const askButtons = l => `<div class="acts">${l.plan ? `<button class="main" data-act="deliver" data-id="${l.id}">確認交付</button><button data-act="accept" data-id="${l.id}">改時間地點</button>` : `<button class="main" data-act="accept" data-id="${l.id}">接受</button>`}<button class="danger" data-act="deny" data-id="${l.id}">拒絕</button></div>`;
function renderManage() {
  const fill = (id, key, all, text) => {
    const old = $(id).value, vals = uniq(key);
    $(id).innerHTML = `<option value="">${all}</option>` + vals.map(v => `<option value="${esc(v)}">${esc(text(v))}</option>`).join('');
    $(id).value = vals.includes(old) ? old : '';
  };
  $('man-projects').innerHTML = uniq('project').map(v => `<option value="${esc(projectText(v))}">`).join('');
  fill('man-dept', 'dept', '全部部門', v => v);
  const q = $('man-q').value.trim(), pj = $('man-project').value, dp = $('man-dept').value;
  // 每筆借還紀錄一列；還有庫存的零件另列一列「在庫」
  const byPart = new Map(groupSlips([...db.loans, ...db.denied], l => l.partId).map(g => [g[0].partId, g]));
  const slips = new Map(groupSlips([...db.loans, ...db.denied]).map(g => [slipKey(g[0]), g]));
  const rows = db.parts.flatMap(p => {
    const loans = [...(byPart.get(p.id) || [])].reverse();
    return [...(!p.gone && (free(p) || !loans.some(l => !l.ret && !l.denied)) ? [[p, null]] : []), ...loans.map(l => [p, l])];
  }).filter(([p, l]) => (!pj || projectHas(pj, p.project)) && (!dp || p.dept === dp) &&
    has(q, p.name, p.id, projectText(p.project), l ? l.from : names(p), l?.borrower || '', l?.borrowerUnit || '', l ? giverText(l) : '', (l?.ret || l?.back)?.receiver || '', (l?.ret || l?.back)?.place || '', (l ? l.codes || [] : codesOf(p)).join(' '), (l ? l.acc || [] : p.acc).map(a => a.name).join(' ')));
  const rank = l => l?.pending || l?.back ? -1 : !l ? 2 : l.ret || l.denied ? 3 : isLate(l) ? 0 : 1;
  rows.sort((a, b) => rank(a[1]) - rank(b[1]));
  // 借還紀錄以單計算，在庫以零件計算
  const count = list => list.filter(r => !r[1]).length + countSlips(list.map(r => r[1]).filter(Boolean));
  $('tabs').innerHTML = Object.entries(TABS).map(([k, [name, ok]]) =>
    `<button data-act="tab" data-v="${k}" aria-pressed="${ui.tab === k}">${name} ${count(rows.filter(r => ok(r[1])))}</button>`).join('');
  const show = rows.filter(r => TABS[ui.tab][1](r[1]));
  const none = '<span class="none">－</span>';
  const heads = ['零件名稱', '數量', '產品編號', '所在位置', '借出者', '交付者', '借出日期範圍', '歸還接收人', '歸還地點', '狀態'];
  const who = (name, unit) => esc(name) + (unit ? `<small>${esc(unit)}</small>` : '');
  const row = ([p, l]) => {
    const cells = [
      `<button class="link" data-act="detail" data-id="${p.id}">${esc(p.name)}</button>${p.gone ? '<small>（零件已刪除）</small>' : ''}<small>${esc(owner(p))}</small>${l ? '' : soonLine(p.id)}${accText(l ? l.acc : p.acc) ? `<small>配件：${esc(accText(l ? l.acc : p.acc))}</small>` : ''}`,
      `${l ? l.qty : free(p)}${p.gone ? '' : `<small>總數 ${total(p)}</small>`}${l?.back ? `<small>登記歸還 ${esc(backText(l.back))}</small>` : ''}`,
      (l ? l.codes.length : p.coded) ? esc(shortCodes(l ? l.codes : codesOf(p))) : none,
      l ? placeCell(`${p.id}|${l.from}`, l.from) : `<div class="places">${p.places.map(x => placeCell(`${p.id}|${x.place}`, x.place, `<small>${x.qty} 個</small>`)).join('')}</div>`,
      l ? who(l.borrower, l.borrowerUnit) : none,
      l && giverText(l) ? who(l.lender, l.lenderUnit || l.lenderAccount) : none,
      l ? `<span class="who">${day(l.start)} 至</span><br><span class="who">${day(l.due)}</span>` : none,
      l?.ret ? `${esc(l.ret.receiver)}<small>${day(l.ret.date)}</small>` : l?.back?.receiver ? `${esc(l.back.receiver)}<small>待確認</small>` : none,
      l?.ret ? placeCell(l.id, l.ret.place) : l?.back ? placeCell(l.id, l.back.place, '<small>待確認</small>') : none,
      badge(loanStatus(l)) + (l && isReady(l) ? `<small>${planTime(l)}<br>${esc(l.plan.place)}</small>` : l?.denied ? `<small>${day(l.denied)}</small>` : ''),
      !l ? `<button data-act="borrow" data-id="${p.id}" ${free(p) ? '' : 'disabled'}>借出</button>` : l.ret || l.denied ? '' : l.pending ? askButtons(l) : `<div class="acts"><button class="main" data-act="return" data-id="${l.id}">${l.back ? '確認歸還' : '歸還'}</button>${l.back ? '' : `<button data-act="modify" data-id="${l.id}">修改</button>`}</div>`,
    ];
    return '<tr>' + cells.map((c, i) => `<td data-l="${heads[i] || ''}"${[4, 5, 7].includes(i) ? ' class="who"' : ''}>${c}</td>`).join('') + '</tr>';
  };
  const slip = list => {
    const l = list[0][1], all = slips.get(slipKey(l)), ask = all.filter(isAsk), wait = all.filter(isReady), back = all.filter(x => x.back), out = all.filter(canReturn), seen = list.map(x => x[1]);
    return `<tbody class="slip"><tr class="slip-head"><td colspan="${heads.length + 1}"><div><span><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> ${day(l.start)} 的借用單，共 ${kinds(all)} 項${kinds(seen) < kinds(all) ? `，目前顯示 ${kinds(seen)} 項` : seen.length < all.length ? '，目前只顯示部分紀錄' : ''}</span>
      <span class="acts">${ask.length > 1 ? `<button class="main" data-act="accept-all" data-id="${ask[0].id}">全部接受（${kinds(ask)} 項）</button>` : ''}${wait.length > 1 ? `<button class="main" data-act="deliver-all" data-id="${wait[0].id}">全部確認交付（${kinds(wait)} 項）</button>` : ''}${back.length > 1 ? `<button class="main" data-act="confirm-all" data-id="${back[0].id}">全部確認歸還（${kinds(back)} 項）</button>` : ''}${out.length > 1 ? `<button data-act="return-all" data-id="${out[0].id}">整張歸還（${kinds(out)} 項）</button>` : ''}</span></div></td></tr>${list.map(row).join('')}</tbody>`;
  };
  const groups = groupSlips(show, ([p, l]) => l ? slipKey(l) : p.id), more = groups.length - ui.shown;
  $('rows').innerHTML = show.length
    ? `<table><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}<th></th></tr></thead>${groups.slice(0, ui.shown).map(g => g[0][1] ? slip(g) : `<tbody>${row(g[0])}</tbody>`).join('')}</table>${more > 0 ? `<div class="more"><button data-act="more">顯示更多（還有 ${more} 組）</button></div>` : ''}`
    : !db.parts.length ? noParts() : '<div class="empty"><p>沒有符合條件的紀錄</p><button data-act="clear">清除篩選</button></div>';
}

/* ---------- 日曆 ---------- */
// 每筆借出紀錄有兩個日子：借出日與預計歸還日。申請中、待交付和被拒絕的還沒借出，不列入
function calendarDays() {
  const q = $('cal-q').value.trim(), days = new Map();
  const put = (date, kind, l) => days.has(date) ? days.get(date).push({ kind, l }) : days.set(date, [{ kind, l }]);
  for (const l of db.loans) {
    const p = part(l.partId);
    if (l.pending || !has(q, p.name, p.id, projectText(p.project), l.borrower, l.borrowerUnit || '', (l.codes || []).join(' '))) continue;
    put(l.start, 'lend', l);
    put(l.due, l.ret ? 'done' : isLate(l) ? 'late' : 'due', l);
  }
  const order = ['late', 'due', 'lend', 'done'];
  for (const list of days.values()) list.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return days;
}
const EVENT = { lend: '借出', due: '預計歸還', late: '逾期未還', done: '已歸還' };
// 分批歸還或從多個位置拿的同一項零件，格子裡只算一項
const calendarItems = list => groupSlips(list, e => [e.kind, e.l.partId, slipKey(e.l)].join('|')).map(g => g[0]);
function renderCalendar() {
  const today = isoDay(), month = ui.month || today.slice(0, 7), [y, m] = month.split('-').map(Number);
  const days = calendarDays(), size = new Date(y, m, 0).getDate(), lead = new Date(y, m - 1, 1).getDay();
  $('cal-title').textContent = `${y} 年 ${m} 月`;
  const cell = n => {
    const date = `${month}-${String(n).padStart(2, '0')}`, items = calendarItems(days.get(date) || []);
    const head = `<b${date === today ? ' class="today"' : ''}>${n}</b>`;
    if (!items.length) return `<div class="day">${head}</div>`;
    const lends = items.filter(e => e.kind === 'lend'), dues = items.filter(e => e.kind !== 'lend'); // dues 已排序，逾期的在最前面
    return `<button class="day" data-act="day" data-id="${date}" aria-label="${m} 月 ${n} 日${date === today ? '（今天）' : ''}：${[lends.length && `借出 ${lends.length} 項`, dues.length && `預計歸還 ${dues.length} 項`].filter(Boolean).join('，')}">${head}
      ${items.slice(0, 3).map(({ kind, l }) => `<span class="ev ${kind}"><small>${EVENT[kind]}・${esc(l.borrower)}</small><span>${esc(part(l.partId).name)}</span></span>`).join('')}${items.length > 3 ? `<span class="rest">還有 ${items.length - 3} 項</span>` : ''}
      ${lends.length ? `<span class="n ev lend">借 ${lends.length}</span>` : ''}${dues.length ? `<span class="n ev ${dues[0].kind}">還 ${dues.length}</span>` : ''}</button>`;
  };
  const blank = n => '<div class="day off"></div>'.repeat(n);
  const any = [...days.keys()].some(d => d.startsWith(month));
  $('cal').innerHTML = `<div class="cal">${[...'日一二三四五六'].map(d => `<div class="wd">${d}</div>`).join('')}${blank(lead)}${Array.from({ length: size }, (_, i) => cell(i + 1)).join('')}${blank((7 - (lead + size) % 7) % 7)}</div>
    ${any ? '' : `<p class="more">${$('cal-q').value.trim() ? '這個月沒有符合的紀錄' : '這個月沒有借出或預計歸還的紀錄'}</p>`}`;
}
function dayPanel(date) {
  backTo = formSubmit = null;
  const list = calendarDays().get(date) || [];
  const block = (title, some) => some.length ? `<div><h3>${title}</h3>${some.map(({ l }) => `<div class="loan"><div><button class="link" data-act="detail" data-id="${l.partId}"><strong>${esc(part(l.partId).name)}</strong></button> ${amount(l)} ${badge(loanStatus(l))}
      <br><small>${esc(withUnit(l.borrower, l.borrowerUnit))} 借用・${day(l.start)} 至 ${day(l.due)}${l.ret ? `・${day(l.ret.date)} 歸還` : ''}${codeLine(l)}${accLine(l)}</small></div></div>`).join('')}</div>` : '';
  panel(`${top_(`${day(date)}（${'日一二三四五六'[new Date(date + 'T00:00').getDay()]}）`)}${block('預計這天歸還', list.filter(e => e.kind !== 'lend'))}${block('這天借出', list.filter(e => e.kind === 'lend'))}${list.length ? '' : '<p class="none">這天沒有借出或預計歸還的紀錄</p>'}`);
  here = () => dayPanel(date);
}

/* ---------- 專案 ---------- */
function renderProjects() {
  const q = $('pro-q').value.trim();
  const list = db.projects.filter(x => has(q, x.code, x.name)).sort((a, b) => a.code.localeCompare(b.code, 'zh-Hant'));
  $('project-rows').innerHTML = list.length ? `<table><thead><tr><th>專案編號</th><th>專案名稱</th><th>零件</th><th></th></tr></thead><tbody>${list.map(x => {
    const n = live().filter(p => p.project === x.code).length, id = esc(x.code);
    return `<tr><td><strong>${id}</strong></td><td>${x.name ? esc(x.name) : '<span class="none">尚未填寫名稱</span>'}</td>
      <td>${n ? `<button class="link" data-act="project-parts" data-id="${id}">${n} 項</button>` : '0 項'}</td>
      <td><div class="acts"><button data-act="project-edit" data-id="${id}">編輯</button><button class="danger" data-act="project-delete" data-id="${id}">刪除</button></div></td></tr>`;
  }).join('')}</tbody></table>` : `<div class="empty"><p>${q ? '找不到符合的專案' : '還沒有專案'}</p></div>`;
}
function projectForm(code) {
  const x = db.projects.find(y => y.code === code);
  backTo = null;
  panel(`${top_(x ? '編輯專案' : '新增專案')}<form>${field('code', '專案編號', x?.code, 'placeholder="例如 PRJ-2615"')}${field('name', '專案名稱', x?.name)}
    ${x ? '<p class="demo">修改編號時，歸屬這個專案的零件會一起更新。</p>' : ''}${buttons(x ? '儲存' : '新增專案')}</form>`);
  formSubmit = d => {
    if (x && !projectExists(code)) return wrong(`${STALE}。`);
    const next = upper(d.code);
    if (next === NONE) return wrong(`「${NONE}」是保留字，不能當作專案編號。`, 'f-code');
    if (db.projects.some(y => upper(y.code) === next && y.code !== code)) return wrong(`專案編號 ${next} 已經存在。`, 'f-code');
    change(x ? '已儲存專案' : `已新增專案 ${next}`, () => {
      const now = db.projects.find(y => y.code === code);
      if (!now) return db.projects.push({ code: next, name: d.name });
      Object.assign(now, { code: next, name: d.name });
      for (const p of db.parts) if (p.project === code) p.project = next;
      if (ui.project === code) ui.project = next;
    }, true, closePanel);
  };
}
/* ---------- 部門 ---------- */
function renderDepts() {
  const list = [...db.depts].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
  $('dept-rows').innerHTML = list.length ? `<table><thead><tr><th>部門名稱</th><th>零件</th><th></th></tr></thead><tbody>${list.map(name => {
    const n = live().filter(p => p.dept === name).length, id = esc(name);
    return `<tr><td><strong>${id}</strong></td><td>${n ? `<button class="link" data-act="dept-parts" data-id="${id}">${n} 項</button>` : '0 項'}</td>
      <td><div class="acts"><button data-act="dept-edit" data-id="${id}">編輯</button><button class="danger" data-act="dept-delete" data-id="${id}">刪除</button></div></td></tr>`;
  }).join('')}</tbody></table>` : '<div class="empty"><p>還沒有部門</p></div>';
}
function deptForm(old) {
  backTo = null;
  panel(`${top_(old ? '編輯部門' : '新增部門')}<form>${field('name', '部門名稱', old)}
    ${old ? '<p class="demo">修改名稱時，歸屬這個部門的零件會一起更新。</p>' : ''}${buttons(old ? '儲存' : '新增部門')}</form>`);
  formSubmit = d => {
    if (old && !db.depts.includes(old)) return wrong(`${STALE}。`);
    if (d.name === NONE) return wrong(`「${NONE}」是保留字，不能當作部門名稱。`, 'f-name');
    if (db.depts.some(x => sameText(x, d.name) && x !== old)) return wrong(`部門「${d.name}」已經存在。`, 'f-name');
    change(old ? '已儲存部門' : `已新增部門「${d.name}」`, () => {
      const at = db.depts.indexOf(old);
      if (at < 0) return db.depts.push(d.name);
      db.depts[at] = d.name;
      for (const p of db.parts) if (p.dept === old) p.dept = d.name;
      if (ui.dept === old) ui.dept = d.name;
    }, true, closePanel);
  };
}

/* ---------- 管理員 ---------- */
function renderAdmins() {
  $('admin-rows').innerHTML = `<table><thead><tr><th>姓名</th><th>帳號</th><th></th></tr></thead><tbody>${db.admins.map(x => {
    const id = esc(x.account);
    return `<tr><td><strong>${esc(x.name)}</strong>${x.account === me ? '<small>目前登入</small>' : ''}</td><td>${id}</td>
      <td><div class="acts"><button data-act="admin-edit" data-id="${id}">編輯</button><button class="danger" data-act="admin-delete" data-id="${id}" ${x.account === me ? 'disabled title="不能刪除自己的帳號"' : ''}>刪除</button></div></td></tr>`;
  }).join('')}</tbody></table>`;
}
const PASS_MIN = online ? 8 : 4;
function adminForm(account) {
  const old = account && adminOf(account), pass = 'type="password"';
  const secret = (name, label) => old ? field(name, label, '', pass, 'half').replace(' required', '') : field(name, label, '', pass, 'half');
  backTo = null;
  panel(`${top_(old ? '編輯管理員' : '新增管理員')}<form>${field('name', '姓名', old?.name)}
    ${old ? `<dl><dt>帳號</dt><dd>${esc(old.account)}</dd></dl>` : field('account', '帳號 <small>英文、數字或 . _ -，建立後不能修改</small>')}
    ${secret('password', old ? '新密碼 <small>不改就留空</small>' : `密碼 <small>至少 ${PASS_MIN} 個字</small>`)}${secret('again', '再輸入一次密碼')}
    ${online ? '' : '<p class="demo">目前是測試版，密碼沒有加密，請不要使用真正的密碼。</p>'}${buttons(old ? '儲存' : '新增管理員')}</form>`);
  formSubmit = d => {
    if (!old && !/^[\w.-]+$/.test(d.account)) return wrong('帳號只能使用英文、數字或 . _ -。', 'f-account');
    if (!old && adminOf(d.account)) return wrong(`帳號 ${d.account} 已經存在。`, 'f-account');
    if ((!old || d.password) && d.password.length < PASS_MIN) return wrong(`密碼至少要 ${PASS_MIN} 個字。`, 'f-password');
    if (d.password !== d.again) return wrong('兩次輸入的密碼不一樣。', 'f-again');
    if (old && !adminOf(account)) return wrong('這個帳號已在其他視窗刪除，請關閉後重新查看。');
    change(old ? `已儲存管理員「${d.name}」` : `已新增管理員「${d.name}」`, () => {
      if (!old) return db.admins.push({ account: d.account, name: d.name, password: d.password });
      Object.assign(adminOf(account), { name: d.name }, d.password && { password: d.password });
    }, !(online && old && d.password), closePanel); // 後台不會把舊密碼傳回來，所以改密碼不能復原
  };
}

const PAGES = { find: renderFind, back: renderBack, manage: renderManage, calendar: renderCalendar, projects: renderProjects, depts: renderDepts, admins: renderAdmins };
// 畫面重畫後原本的按鈕會換成新的，用同樣的識別找回來，鍵盤操作才不用從頭開始
const focusKey = e => !e || e === document.body ? '' : e.id ? '#' + CSS.escape(e.id) : !e.dataset.act ? '' :
  ['act', 'id', 'key', 'v', 'ref', 'at'].filter(k => k in e.dataset).map(k => `[data-${k}="${CSS.escape(e.dataset[k])}"]`).join('');
const refocus = key => { if (key && (document.activeElement || document.body) === document.body) document.querySelector(key)?.focus({ preventScroll: true }); };
let openedBy = ''; // 打開面板的按鈕
const TITLE = document.title;
function render() {
  const key = focusKey(document.activeElement);
  let page = location.hash.slice(1);
  if (!Object.hasOwn(PAGES, page)) page = 'find';
  if (admin && page === 'back') { // 管理員在管理頁直接歸還
    history.replaceState(null, '', '#manage');
    page = 'manage';
  }
  if (!admin && page !== 'find' && page !== 'back') {
    history.replaceState(null, '', '#find');
    if (!($('dlg').open && dirty)) loginForm(page); // 正在填的表單不要蓋掉
    page = 'find';
  }
  document.querySelectorAll('[data-admin]').forEach(b => { b.hidden = !admin; });
  $('login-btn').hidden = $('guide').hidden = $('nav-back').hidden = admin;
  $('nav-manage').hidden = $('nav-calendar').hidden = $('nav-projects').hidden = $('nav-depts').hidden = $('nav-admins').hidden = !admin;
  if (online) document.querySelector('[data-act=reset]').hidden = true; // 後台是真正的資料，不提供還原範例
  $('me').textContent = admin ? adminOf(me).name : '';
  $('nav-find').textContent = admin ? '找零件' : '登記借用';
  for (const p of Object.keys(PAGES)) {
    $('page-' + p).hidden = p !== page;
    page === p ? $('nav-' + p).setAttribute('aria-current', 'page') : $('nav-' + p).removeAttribute('aria-current');
  }
  const late = countSlips(db.loans.filter(isLate)), ask = countSlips(db.loans.filter(isAsk)), wait = countSlips(db.loans.filter(isReady)), back = countSlips(db.loans.filter(l => l.back));
  $('guide').innerHTML = nextBorrow ? `正在繼續 <strong>${esc(nextBorrow.borrower)}</strong> 的登記，同一天借出的會合併成一張單。<button data-act="fresh">換人登記</button>` : '選擇要借的零件，填寫借用登記表。管理員接受後，到「我的借用」查看交付時間和地點。';
  $('ask-count').textContent = ask ? `申請中 ${ask}` : '';
  $('back-count').textContent = back ? `待確認歸還 ${back}` : '';
  $('wait-count').textContent = wait ? `待交付 ${wait}` : '';
  $('late-count').textContent = late ? `逾期 ${late}` : '';
  document.title = (admin && ask + back ? `（${ask + back}）` : '') + TITLE; // 切到其他分頁時也看得到有幾張單要處理
  drawNews();
  PAGES[page]();
  refocus(key);
}

/* ---------- 側邊面板 ---------- */
let panelAt = 0;
function panel(html) {
  formLive = null;
  panelAt = Date.now();
  const open = $('dlg').open;
  if (!open) openedBy = focusKey(document.activeElement);
  $('dlg-body').innerHTML = html;
  if (open) $('dlg-body').querySelector('[data-act=close]')?.focus({ preventScroll: true }); else $('dlg').showModal();
  $('dlg').scrollTop = 0;
  here = null;
  dirty = false;
}
function shut() {
  backTo = here = formSubmit = formLive = null;
  dirty = false;
  if (!$('dlg').open) return;
  $('dlg').close();
  // 回到打開面板的按鈕；按鈕已經不在（例如已交付）就回到這一頁的開頭
  const old = openedBy && document.querySelector(openedBy), page = document.querySelector('main:not([hidden])');
  if (!old) page.tabIndex = -1;
  (old || page).focus({ preventScroll: true });
}
function closePanel() {
  const go = backTo;
  if (!go) return shut();
  backTo = formSubmit = null;
  go();
}
const cameFrom = () => $('dlg').open ? here : null; // 從哪個畫面打開表單
const keepText = () => !(dirty && formSubmit && $('dlg').open) || sure('填寫的內容還沒送出，確定要放棄嗎？');
const STALE = '這筆資料已在其他視窗更新，請重新查看';
function stale() { shut(); render(); toast(STALE); }
const top_ = title => `<div class="top"><h2 id="dlg-title">${title}</h2><button type="button" data-act="close">關閉</button></div>`;

const codeLine = l => l.codes?.length ? `<br>產品編號：${codesHtml(l.codes)}` : '';
function detail(id) {
  const p = part(id);
  if (!p) return shut();
  backTo = formSubmit = null;
  const now = openLoans(id).filter(l => !l.pending), waits = openLoans(id).filter(l => l.pending), old = db.loans.filter(l => l.partId === id && l.ret).reverse();
  panel(`${top_(esc(p.name))}${p.gone ? '<p class="demo">這個零件已刪除，只保留借還紀錄。</p>' : ''}
    <dl>${p.gone ? '' : `<dt>可借數量</dt><dd><strong>${free(p)}</strong>／總數 ${total(p)}</dd>${soonest(id) ? `<dt>最快歸還</dt><dd>${soonest(id)}</dd>` : ''}`}
    ${p.project ? `<dt>專案編號</dt><dd>${esc(projectText(p.project))}</dd>` : ''}${p.dept ? `<dt>歸屬部門</dt><dd>${esc(p.dept)}</dd>` : ''}<dt>零件編號</dt><dd>${p.id}</dd>${p.acc.length && !p.gone ? `<dt>配件</dt><dd>${p.acc.map(a => `${esc(a.name)}：在庫 ${a.qty} 個${accOut(id, a.name) ? `，借出或待交付 ${accOut(id, a.name)} 個` : ''}`).join('<br>')}</dd>` : ''}</dl>
    ${p.gone ? '' : `<div class="acts"><button class="main" data-act="borrow" data-id="${id}" ${free(p) ? '' : 'disabled'}>${free(p) ? '借出' : '已全數借出'}</button>
    <button data-act="edit" data-id="${id}">編輯資料</button><button class="danger" data-act="delete" data-id="${id}">刪除</button></div>
    <div><h3>所在位置</h3>${p.places.map(x => `<div class="spot"><div class="top"><strong>${esc(x.place)}</strong><span>在庫 ${x.qty} 個</span></div>${p.coded && x.qty ? `<small>產品編號：${codesHtml(x.codes)}</small>` : ''}
      <div class="pics">${x.photos.map((_, i) => thumb(`${id}|${x.place}`, x.place, i)).join('') || '<span class="none">沒有照片</span>'}</div></div>`).join('')}</div>`}
    ${waits.length ? `<div><h3>申請中與待交付</h3>${waits.map(l => `<div class="loan"><div><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> 登記借用 ${amount(l)} ${badge(loanStatus(l))}
      <br><small>${day(l.start)} 至 ${day(l.due)}・取自 ${esc(l.from)}${codeLine(l)}${accLine(l)}${l.plan ? `<br>預計 ${planTime(l)} 在 ${esc(l.plan.place)} 交付` : ''}</small></div>${askButtons(l).replace('</div>', `<button data-act="modify" data-id="${l.id}">修改</button></div>`)}</div>`).join('')}</div>` : ''}
    ${p.gone ? '' : `<div><h3>目前借出</h3>${now.map(l => `<div class="loan"><div><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> 借走 ${amount(l)} ${badge(loanStatus(l))}
      <br><small>${day(l.start)} 至 ${day(l.due)}・${esc(giverText(l))} 交付・取自 ${esc(l.from)}${codeLine(l)}${accLine(l)}${l.back ? `<br>已登記歸還 ${esc(backText(l.back))}，等待確認` : ''}</small></div><div class="acts">${l.back ? `<button class="main" data-act="return" data-id="${l.id}">確認歸還</button><button data-act="unback" data-id="${l.id}">退回歸還登記</button>` : `<button data-act="return" data-id="${l.id}">歸還</button><button data-act="modify" data-id="${l.id}">修改／延期</button><button data-act="cancel" data-id="${l.id}">取消登記</button>`}</div></div>`).join('') || '<p class="none">沒有借出中的紀錄</p>'}</div>`}
    <div><h3>歸還紀錄</h3>${old.map(l => `<div class="loan"><div class="place">${thumb(l.id, l.ret.place)}<div><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> 歸還 ${l.qty ? `${l.qty} 個` : '配件'}，${esc(l.ret.receiver)} 接收
      <br><small>${day(l.ret.date)}・放在 ${esc(l.ret.place)}${codeLine(l)}${accLine(l)}</small></div></div></div>`).join('') || '<p class="none">還沒有歸還紀錄</p>'}</div>`);
  here = () => detail(id);
}

/* ---------- 表單 ---------- */
const field = (name, label, value = '', attrs = '', cls = '') =>
  `<label class="${cls}"><span>${label}</span><input id="f-${name}" name="${name}" value="${esc(value)}" required autocomplete="off" ${attrs.includes('maxlength') ? '' : 'maxlength="60"'} ${attrs}></label>`;
const SHORT = 'maxlength="20"'; // 姓名與單位
// 交付者由管理員交付時決定：先帶入登入的管理員，也可以改成其他人；l 是要更正的借出紀錄
const lenderFields = l => field('lender', '交付者 <small>可改填</small>', l ? l.lender : adminOf(me).name, SHORT, 'half') + field('lenderUnit', '交付者所屬單位 <small>選填</small>', l?.lenderUnit, SHORT, 'half').replace(' required', '');
const giver = (d, l) => ({ lender: d.lender, lenderUnit: d.lenderUnit, lenderAccount: l && d.lender === l.lender ? l.lenderAccount : d.lender === adminOf(me).name ? me : '' });
// 最長借一年
const yearAfter = d => String(+d.slice(0, 4) + 1).padStart(4, '0') + (d.slice(4) === '-02-29' ? '-02-28' : d.slice(4));
const dueError = (due, start, min = start) => due < min ? (min === start ? '預計歸還日期不能早於借出日期。' : '預計歸還日期不能早於今天。') : due > yearAfter(start) ? '預計歸還日期最多只能到借出後一年。' : '';
const withUnit = (name, unit) => name + (unit ? `（${unit}）` : ''); // 舊紀錄沒有單位
// 還沒交付就沒有交付者；有填單位就顯示單位，沒填就顯示帳號；帳號只給管理員看
const giverText = l => l.pending || !l.lender ? '' : withUnit(l.lender, l.lenderUnit || admin && l.lenderAccount);
// 下拉選單；選「其他」時才出現必填的空白欄位
const pickField = (key, label, value, list, extras) => `<div class="half choose">
  <label><span>${label}</span><select id="f-${key}" name="${key}" required data-pick><option value="">請選擇</option><option ${value === NONE ? 'selected' : ''}>${NONE}</option>
  ${list.map(([v, text]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(text)}</option>`).join('')}<option value="${OTHER}">其他（自行輸入）</option></select></label>
  ${extras.map(([name, text]) => `<label hidden><span>${text}</span><input id="f-${name}" name="${name}" required disabled autocomplete="off" maxlength="60"></label>`).join('')}</div>`;
function syncPicks() {
  const picks = [$('f-project'), $('f-dept')];
  picks.forEach((s, i) => {
    s.closest('.choose').querySelectorAll('input').forEach(input => {
      input.disabled = input.closest('label').hidden = s.value !== OTHER;
    });
    // 一邊選了不歸屬，另一邊就不能再選
    [...s.options].find(o => o.value === NONE).disabled = picks[1 - i].value === NONE;
  });
}
const options = (id, list) => `<datalist id="${id}">${list.map(v => `<option value="${esc(v)}">`).join('')}</datalist>`;
// 沒登入的人不提供姓名建議，避免看到其他人的借用資料
const people = () => !admin ? '' : options('people', [...new Set([...db.admins.filter(x => x.name !== DEMO_ADMIN.name).map(x => x.name), ...PEOPLE, ...db.loans.flatMap(l => [l.borrower, l.lender, l.ret?.receiver])])].filter(Boolean));
const places = () => options('places', [...new Set(live().flatMap(p => p.places.map(x => x.place)))].sort());
const buttons = text => `<p class="err" id="err" role="alert"></p><div class="acts"><button class="main">${text}</button><button type="button" data-act="close">取消</button></div>`;
// 勾選產品編號，數量等於勾選的個數；on 是預先勾選的編號，n 是第一個欄位的序號，at 是第幾個位置
const codeBox = (codes, on, n = 0, at = 0) => `${codes.length > MANY ? `<div class="code-tools" data-at="${at}">
  <div class="one"><input type="search" data-tool="find" autocomplete="off"><button type="button" data-act="codes-multi" data-at="${at}">多選</button></div>
  <div class="range" data-multi><input data-tool="from" placeholder="從，例如 ${esc(cutCode(codes[0])[2] || codes[0])}" aria-label="從哪個編號" autocomplete="off"><span>到</span><input data-tool="to" placeholder="例如 ${esc(cutCode(codes.at(-1))[2] || codes.at(-1))}" aria-label="到哪個編號" autocomplete="off"><button type="button" data-act="codes-range" data-at="${at}">勾選範圍</button></div>
  <div class="acts" data-multi><button type="button" data-act="codes-all" data-at="${at}">全選</button><button type="button" data-act="codes-none" data-at="${at}">全部取消</button></div><small role="status"></small></div>` : ''}<div class="codes" data-at="${at}">${codes.map((c, i) => `<label><input type="checkbox" name="code" id="f-code-${n + i}" data-at="${at}" value="${esc(c)}" ${on?.includes(c) ? 'checked' : ''}>${esc(c)}</label>`).join('')}</div>`;
// 編號很多時，把已選的列在下方，不用捲動就能核對
const codeView = (n, on) => n > MANY ? `<p class="demo" id="code-view">${viewText(on || [])}</p>` : '';
const viewText = list => list.length ? `已選：${codesHtml(list)}` : '還沒選擇產品編號';
function countCodes() {
  const list = pickedCodes();
  $('code-n').textContent = list.length;
  for (const x of $('dlg-body').querySelectorAll('.code-tools [role=status]')) x.textContent = ''; // 上一次勾選的結果已經過時
  if ($('code-view')) $('code-view').innerHTML = viewText(list);
}
// 每個位置各有一組搜尋與範圍勾選，at 是第幾個位置
function codeTools(at) {
  const box = $('dlg-body').querySelector(`.code-tools[data-at="${at}"]`), labels = [...$('dlg-body').querySelectorAll(`.codes[data-at="${at}"] label`)];
  return { val: k => clean(box.querySelector(`[data-tool=${k}]`).value), say: t => { box.querySelector('[role=status]').textContent = t; }, all: box.querySelector('[data-act=codes-all]'), labels };
}
// 打開時一次只能選一個，按「多選」才出現範圍與全選；編號少、沒有搜尋列的表單照舊可以複選
const single = () => !!$('dlg-body').querySelector('.code-tools [data-multi][hidden]');
function codeMode(multi) {
  for (const x of $('dlg-body').querySelectorAll('.code-tools [data-multi]')) x.hidden = !multi;
  for (const x of $('dlg-body').querySelectorAll('[data-act=codes-multi]')) x.hidden = multi;
  for (const x of $('dlg-body').querySelectorAll('[data-tool=find]')) {
    const last = cutCode(x.closest('.code-tools').nextElementSibling.querySelector('input').value);
    x.placeholder = multi ? '搜尋產品編號' : `輸入產品編號，例如 ${last[2] || last[0]}`;
    x.setAttribute('aria-label', multi ? '搜尋產品編號' : '輸入一個產品編號');
  }
}
const uncheckAll = () => { for (const x of $('dlg-body').querySelectorAll('[name=code]:checked')) x.checked = false; };
// 打完整編號，或只打最後的數字（5 就是 005），剛好對到一個就選它
function exactCode(labels, q) {
  const value = x => x.querySelector('input').value, full = labels.filter(x => plain(value(x)) === plain(q));
  const hit = full.length ? full : /^\d+$/.test(plain(q)) ? labels.filter(x => cutCode(value(x))[2] && +cutCode(value(x))[2] === +plain(q)) : [];
  return hit.length === 1 ? hit : [];
}
function findCodes(at) {
  const { val, say, all, labels } = codeTools(at), q = val('find');
  for (const x of labels) x.hidden = !has(q, x.textContent);
  const n = labels.filter(x => !x.hidden).length;
  all.textContent = q ? '勾選搜尋結果' : '全選';
  all.disabled = !n;
  const hit = q && single() ? exactCode(labels, q) : [];
  if (q && single()) { uncheckAll(); setCodes(hit, true); } // 欄位裡打的就是要選的那一個
  if (hit.length) hit[0].hidden = false;
  say(!q ? '' : hit.length ? `已選 ${hit[0].textContent}` : n ? `找到 ${n} 個${single() ? '，請打完整編號或從下方點選' : ''}` : '找不到符合的編號');
}
function setCodes(labels, on) {
  for (const x of labels) { const c = x.querySelector('input'); c.checked = on && !c.disabled; }
  dirty = true;
  countCodes();
}
// 可以只打數字（1 到 40），也可以打完整編號
function pickRange(at) {
  const { val, say, labels } = codeTools(at), [a, b] = ['from', 'to'].map(k => cutCode(upper(val(k))));
  if (!a[2] || !b[2]) return say('請輸入開始和結束的編號');
  if (a[1] && b[1] && a[1] !== b[1]) return say('開始和結束的編號要是同一種開頭');
  const pre = a[1] || b[1], [lo, hi] = [+a[2], +b[2]].sort((x, y) => x - y);
  const hit = labels.filter(x => { const c = cutCode(upper(x.querySelector('input').value)); return c[2] && (!pre || c[1] === pre) && +c[2] >= lo && +c[2] <= hi; });
  if (!hit.length) return say('這個範圍沒有可選的編號');
  setCodes(hit, true);
  const gap = hi - lo + 1 - hit.length;
  say(`已勾選 ${hit.length} 個${gap > 0 ? `，範圍內另外 ${gap} 個不在這裡` : ''}`);
}
const codePick = (title, codes, on) => `<div><strong>${title}</strong> <small>已選 <span id="code-n">${on ? on.length : 0}</span> 個</small><div id="code-list">${codeBox(codes, on)}</div>${codeView(codes.length, on)}</div>`;
const pickedCodes = () => [...$('dlg-body').querySelectorAll('[name=code]:checked')].map(x => x.value);
// 「SM400-001～100」或「SM400-001～SM400-100」展開成每個編號；不是範圍傳回 null，範圍寫錯傳回 []
const RANGE_MAX = 1000;
function openRange(text) {
  const m = /^(.*\d)\s*[~〜∼]\s*(.*\d)$/.exec(text.normalize('NFKC'));
  if (!m) return null;
  const [, pre, from] = cutCode(m[1]), [, pre2, to] = cutCode(m[2]), n = +to - +from + 1;
  if (pre2 && !sameText(pre, pre2) || !(n > 0 && n <= RANGE_MAX)) return [];
  return Array.from({ length: n }, (_, i) => pre + String(+from + i).padStart(from.length, '0'));
}
const codeParts = text => text.split(/[\n\t\r,，、;；]+/).map(clean).filter(Boolean);
// known 是原本就有的編號，就算裡面有「~」也照原樣保留
const splitCodes = (text, known = []) => codeParts(text).flatMap(c => known.includes(c) ? [c] : openRange(c) || [c]);
const badRange = (text, known = []) => codeParts(text).find(c => !known.includes(c) && openRange(c)?.length === 0);
const rangeError = c => `「${c}」不是正確的範圍。請由小到大輸入，一次最多 ${RANGE_MAX} 個，例如 SM400-001～100。`;
// 編輯時編號很多就用範圍表示；展開後會跟原本不同的照樣一行一個
const codesInput = list => (list.length > MANY ? codeRuns(list).flatMap(r => r.codes.length < 2 || openRange(r.text)?.join() === r.codes.join() ? [r.text] : r.codes) : list).join('\n');
const typedView = x => { const bad = badRange(x.text, x.old?.codes), list = splitCodes(x.text, x.old?.codes); return bad ? `<span class="err">${esc(rangeError(bad))}</span>` : list.length > MANY || openRange(codeParts(x.text)[0] || '') ? codesHtml(list) : ''; };
const summary = p => `<div class="sum"><div><strong>${esc(p.name)}</strong><br><small>${esc(owner(p))}</small></div></div>`;
const wrong = (text, id) => {
  $('err').textContent = text;
  if (text) $('toast').hidden = true; // 提示不要蓋住錯誤訊息
  if (id) $(id)?.focus();
};

// 多張照片欄位，i 是 formPlaces 的索引
function drawPhotos(i) {
  $('photos-' + i).innerHTML = `<div class="pics">${formPlaces[i].photos.map((p, n) => `<div class="shot"><img src="${esc(src(p))}" alt="第 ${n + 1} 張照片"><button type="button" data-act="unphoto" data-i="${i}" data-n="${n}">移除</button></div>`).join('')}</div>
    <div class="acts"><label class="upload">${formPlaces[i].photos.length ? '再加照片' : '拍照或選擇照片'}<input type="file" id="f-photo-${i}" data-i="${i}" accept="image/*" multiple></label>
    ${online ? '' : `<button type="button" data-act="fake" data-i="${i}">加入示意照片（測試用）</button>`}</div>`;
}
const reading = new Map(); // 還在處理照片的欄位
async function readPhotos(i, files) {
  const set = formPlaces[i];
  reading.set(set, (reading.get(set) || 0) + 1);
  wrong('');
  let bad = 0;
  for (const file of files) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise((ok, fail) => { img.onload = ok; img.onerror = fail; img.src = url; });
      // 縮圖後再存，避免塞滿瀏覽器空間
      const k = Math.min(1, 800 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      set.photos.push(await keepPhoto(c.toDataURL('image/jpeg', .7)));
    } catch { bad++; }
    URL.revokeObjectURL(url);
  }
  const at = formPlaces.indexOf(set); // 讀取期間表單可能已關閉，或位置已移除
  reading.get(set) > 1 ? reading.set(set, reading.get(set) - 1) : reading.delete(set);
  if (at < 0 || !formSubmit || !$('photos-' + at)) return;
  dirty = true;
  drawPhotos(at);
  wrong(bad ? `有 ${bad} 張照片無法${online ? '上傳，請確認連線，或' : '讀取，請'}改用 JPG 或 PNG。` : '');
}

function drawPlaces() {
  $('spots').innerHTML = formPlaces.map((x, i) => `<fieldset><legend>位置 ${i + 1}</legend>
    ${field('place-' + i, '位置名稱', x.place, `list="places" data-i="${i}" data-k="place" placeholder="例如 A 區 01 架 2 層"`, formCoded ? '' : 'half')}
    ${formCoded ? `<label><span>在庫的產品編號 <small>一行一個，連號可以輸入範圍，共 <span id="codes-n-${i}">${splitCodes(x.text, x.old?.codes).length}</span> 個</small></span><textarea id="f-codes-${i}" rows="4" data-i="${i}" data-k="text" placeholder="例如&#10;SM400-001～100&#10;SM400-105">${esc(x.text)}</textarea></label><small class="typed" id="codes-view-${i}">${typedView(x)}</small>`
      : field('qty-' + i, '在庫數量', x.qty, `type="number" min="0" step="1" data-i="${i}" data-k="qty"`, 'half')}
    <div class="photos" id="photos-${i}"></div>
    ${x.out ? '<small>還有從這裡借出或待交付的，處理完才能移除這個位置。</small>' : formPlaces.length > 1 ? `<div><button type="button" class="danger" data-act="unplace" data-i="${i}">移除這個位置</button></div>` : ''}</fieldset>`).join('');
  formPlaces.forEach((_, i) => drawPhotos(i));
}
function drawAcc() {
  $('accs').innerHTML = formAcc.map((a, i) => `<fieldset><legend>配件 ${i + 1}</legend>
    ${field('acc-name-' + i, '配件名稱', a.name, `data-i="${i}" data-a="name" placeholder="例如 電源線" ${a.out ? 'readonly' : ''}`, 'half')}${field('acc-qty-' + i, '在庫數量', a.qty, `type="number" min="0" step="1" data-i="${i}" data-a="qty"`, 'half')}
    ${a.out ? `<small>另有 ${a.out} 個借出中或待交付，歸還前不能改名或移除。</small>` : `<div><button type="button" class="danger" data-act="unacc" data-i="${i}">移除這個配件</button></div>`}</fieldset>`).join('');
}
function partForm(id) {
  const p = id ? part(id) : null, out = p ? openLoans(id).length && lent(id) + held(id) : 0;
  if (id && (!p || p.gone)) return stale();
  backTo = id ? () => detail(id) : null;
  // old 記住打開表單時的位置名稱、數量與編號，儲存時才能只套用改過的部分
  const usedAt = place => openLoans(id).some(l => l.from === place);
  formPlaces = p ? p.places.map(x => ({ ...x, photos: [...x.photos], old: { ...x, codes: [...(x.codes || [])] }, out: usedAt(x.place), text: codesInput(x.codes || []) })) : [{ place: '', qty: 1, photos: [], text: '' }];
  formCoded = !!p?.coded;
  formAcc = (p?.acc || []).map(a => ({ ...a, old: { ...a }, out: accOut(id, a.name) }));
  const hadPlaces = formPlaces.map(x => x.old), hadAcc = formAcc.map(a => a.old), hadCoded = formCoded, hadName = p?.name, hadOwner = p && { project: p.project || NONE, dept: p.dept || NONE };
  panel(`${top_(p ? '編輯零件' : '新增零件')}<form>
    ${field('name', '零件名稱', p?.name)}
    ${pickField('project', '專案編號', p && (p.project || NONE), db.projects.map(x => [x.code, projectText(x.code)]).sort(), [['project-new', '新的專案編號'], ['project-name', '新的專案名稱']])}${pickField('dept', '歸屬部門', p && (p.dept || NONE), db.depts.map(x => [x, x]), [['dept-new', '新的部門名稱']])}
    <p class="hint">兩欄都要選，不能同時選「${NONE}」。清單裡沒有的，選「其他」後自行輸入。</p>
    ${out ? `<p class="demo">另有 ${out} 個借出中或待交付，不用算進在庫數量。</p>` : ''}
    <label class="check"><input type="checkbox" id="f-coded" ${formCoded ? 'checked' : ''} ${out ? 'disabled' : ''}><span>每個都有產品編號，借出時要選編號${out ? ' <small>全部歸還後才能更改</small>' : ''}</span></label>
    <div class="places" id="spots"></div><div><button type="button" data-act="place">再加一個位置</button></div>
    <div class="places"><strong>配件 <small>選填，借用時可以選擇要不要一起借</small></strong><div class="places" id="accs"></div></div><div><button type="button" data-act="acc">加入配件</button></div>
    ${buttons(p ? '儲存' : '新增零件')}${places()}</form>`);
  drawPlaces();
  drawAcc();
  syncPicks();
  formSubmit = d => {
    for (const key of ['project', 'dept']) if (d[key + '-new'] === NONE) return wrong(`「${NONE}」請直接從選單選擇。`, `f-${key}-new`);
    // 填表期間可能有人改了專案或部門的名稱；自己沒改選的就沿用最新的
    const latest = p && part(id);
    if (latest && d.name === hadName) d.name = latest.name;
    if (latest) for (const key of ['project', 'dept']) if (d[key] === hadOwner[key]) d[key] = latest[key] || NONE;
    if (d.project !== NONE && d.project !== OTHER && !projectExists(d.project)) return wrong('這個專案已在其他視窗改名或刪除，請關閉後重新選擇。', 'f-project');
    if (d.dept !== NONE && d.dept !== OTHER && !db.depts.includes(d.dept)) return wrong('這個部門已在其他視窗改名或刪除，請關閉後重新選擇。', 'f-dept');
    const project = d.project === NONE ? '' : d.project === OTHER ? upper(d['project-new']) : d.project;
    const same = d.project === OTHER && db.projects.find(x => sameText(x.code, project));
    if (same) return wrong(`專案「${projectText(same.code)}」已經存在，請直接從選單選擇。`, 'f-project-new');
    // 輸入的部門若已在清單裡，就沿用原本那一筆
    const dept = d.dept === NONE ? '' : d.dept === OTHER ? db.depts.find(x => sameText(x, d['dept-new'])) || d['dept-new'] : d.dept;
    if (!project && !dept) return wrong(`專案編號和歸屬部門不能同時選「${NONE}」。`, 'f-project');
    // 填表期間可能有人借出或歸還，所以用「目前數量＋這次改了多少」計算，不直接蓋掉
    const now = p && part(id), busy = p ? openLoans(id) : [];
    if (p && (!now || now.gone || !!now.coded !== hadCoded)) return wrong(`${STALE}。`);
    if (p && formCoded !== hadCoded && busy.length) return wrong('有零件借出中或待交付，不能更改是否使用產品編號。');
    const list = [];
    for (const [i, x] of formPlaces.entries()) {
      const { old, text, out: _, ...rest } = x, place = clean(x.place), typed = formCoded ? splitCodes(text, old?.codes) : [], bad = formCoded && badRange(text, old?.codes);
      if (bad) return wrong(rangeError(bad), 'f-codes-' + i);
      const cur = old && spot(now, old.place);
      if (old && !cur) return wrong(`「${old.place}」已在其他視窗改名或移除，請關閉後重新編輯。`, 'f-place-' + i);
      const codes = !cur || !hadCoded ? typed : !formCoded ? [] : [...typed.filter(c => !old.codes.includes(c) || cur.codes.includes(c)), ...cur.codes.filter(c => !old.codes.includes(c) && !typed.includes(c))];
      const qty = formCoded ? codes.length : +x.qty + (cur && !hadCoded ? cur.qty - old.qty : 0);
      if (qty < 0) return wrong(`填表期間「${place}」有人借走，目前剩 ${cur.qty} 個，請重新確認數量。`, 'f-qty-' + i);
      if (cur && JSON.stringify(rest.photos) === JSON.stringify(old.photos)) rest.photos = cur.photos; // 沒動過照片就用最新的
      list.push({ ...rest, place, codes, qty, old });
    }
    for (const x of hadPlaces.filter(x => x && !formPlaces.some(y => y.old === x))) { // 這次移除的位置
      const cur = spot(now, x.place);
      if (cur && (cur.qty !== x.qty || busy.some(l => l.from === x.place))) return wrong(`填表期間「${x.place}」有借出或歸還，不能移除，請關閉後重新編輯。`);
    }
    if (p) list.push(...now.places.filter(x => !hadPlaces.some(y => y?.place === x.place))); // 填表期間新增的位置
    const seen = new Set(busy.flatMap(l => l.codes || []).map(upper));
    const others = new Map(live().filter(x => x.id !== id).flatMap(x => [...codesOf(x), ...openLoans(x.id).flatMap(l => l.codes || [])].map(c => [upper(c), x.name])));
    for (const [i, x] of list.entries()) for (const c of x.codes || []) {
      const key = upper(c);
      if (seen.has(key)) return wrong(`產品編號「${c}」重複了，或已在借出中、待交付。`, 'f-codes-' + i);
      if (others.has(key) && !hadPlaces.some(y => y?.codes.includes(c))) return wrong(`產品編號「${c}」已經用在「${others.get(key)}」，請確認編號。`, 'f-codes-' + i);
      seen.add(key);
    }
    const twice = list.findIndex((x, i) => list.some((y, j) => j < i && (y.place === x.place || plain(y.place) === plain(x.place) && [x, y].some(z => z.place !== z.old?.place)))); // 只差空格或全半形也算重複；以前存的不擋
    if (twice >= 0) return wrong(`「${list[twice].place}」重複了，請合併成同一個位置。`, 'f-place-' + twice);
    const bare = formPlaces.findIndex(x => !x.old && !x.photos.length);
    if (bare >= 0) return wrong(`請為位置 ${bare + 1} 附上至少一張照片。`, 'f-photo-' + bare);
    if (!list.some(x => x.qty) && !busy.length) return wrong(formCoded ? '請至少輸入 1 個產品編號。' : '總數量至少要有 1 個。', formCoded ? 'f-codes-0' : 'f-qty-0');
    const acc = [];
    for (const [i, a] of formAcc.entries()) {
      const cur = a.old && now.acc.find(x => x.name === a.old.name);
      if (a.old && !cur) return wrong(`配件「${a.old.name}」已在其他視窗改名或移除，請關閉後重新編輯。`, 'f-acc-name-' + i);
      const qty = +a.qty + (cur ? cur.qty - a.old.qty : 0);
      if (qty < 0) return wrong(`填表期間配件「${a.name}」有人借走，目前剩 ${cur.qty} 個，請重新確認數量。`, 'f-acc-qty-' + i);
      acc.push({ name: clean(a.name), qty });
    }
    const lost = hadAcc.find(a => a && !formAcc.some(b => b.old === a) && accOut(id, a.name));
    if (lost) return wrong(`填表期間有人借了配件「${lost.name}」，不能移除，請關閉後重新編輯。`);
    if (p) acc.push(...now.acc.filter(a => !hadAcc.some(b => b?.name === a.name)));
    const again = acc.findIndex((a, i) => acc.findIndex(b => sameText(a.name, b.name)) < i);
    if (again >= 0) return wrong(`配件「${acc[again].name}」重複了，請合併成一筆。`, 'f-acc-name-' + again);
    const moved = p && (list.some(x => x.old && spot(now, x.old.place).qty !== x.old.qty) || hadAcc.some(a => now.acc.find(x => x.name === a.name)?.qty !== a.qty));
    const data = { name: d.name, project, dept, acc, coded: formCoded, places: list.map(({ old, ...x }) => x) };
    const made = [project && !projectExists(project) && `專案 ${project}`, dept && !db.depts.includes(dept) && `部門「${dept}」`].filter(Boolean);
    change((p ? '已儲存零件資料' : `已新增「${d.name}」`) + (made.length ? `，並建立${made.join('、')}` : '') + (moved ? '；填表期間庫存有變動，數量已一併計算' : ''), () => {
      if (project && !projectExists(project)) db.projects.push({ code: project, name: d['project-name'] });
      if (dept && !db.depts.includes(dept)) db.depts.push(dept);
      if (!p) {
        const made = nextId(db.parts, 'P-');
        backTo = () => detail(made);
        return db.parts.unshift({ id: made, ...data });
      }
      Object.assign(now, data);
      const renamed = place => list.find(x => x.old?.place === place)?.place || place;
      for (const l of openLoans(id)) {
        l.from = renamed(l.from);
        if (l.back) l.back.place = renamed(l.back.place);
        for (const a of [...(l.acc || []), ...(l.back?.acc || [])]) a.name = clean(formAcc.find(x => x.old?.name === a.name)?.name || '') || a.name;
      }
    }, true, closePanel);
  };
}

// 借用時勾選要一起借的配件；had 是修改登記時原本借的配件
const accPick = (p, had = []) => !p.acc.length ? '' : `<div class="places"><strong>配件 <small>選填，要一起借的才勾選</small></strong>${p.acc.map((a, i) => {
  const on = had.find(x => x.name === a.name && x.qty);
  return `<div class="acc"><label class="check"><input type="checkbox" id="f-acc-${i}" data-acc="${i}" value="${esc(a.name)}" ${on ? 'checked' : ''} ${a.qty ? '' : 'disabled'}><span>${esc(a.name)} <small>${a.qty ? `可借 ${a.qty} 個` : '已全數借出'}</small></span></label>
  <input type="number" id="f-accq-${i}" min="1" max="${a.qty}" step="1" value="${on ? on.qty : 1}" required ${on ? '' : 'disabled'} aria-label="${esc(a.name)}的數量"></div>`;
}).join('')}</div>`;
const pickedAcc = () => [...$('dlg-body').querySelectorAll('[data-acc]:checked')].map(x => ({ name: x.value, qty: +$('f-accq-' + x.dataset.acc).value }));
// 每個位置各自選數量或編號；可以同時從多個位置拿
function takeBox(p, old) {
  const first = p.places.findIndex(x => x.qty);
  let n = 0;
  return p.places.map((x, i) => {
    const mine = old?.from === x.place, at = n;
    if (p.coded) n += x.codes.length;
    return `<div class="take ${x.qty ? '' : 'off'}"><div>${thumb(`${p.id}|${x.place}`, x.place)}<span>${esc(x.place)}<br><small id="left-${i}">${x.qty ? `可借 ${x.qty} 個` : '已全數借出'}</small></span>
      ${p.coded ? '' : `<input type="number" id="f-take-${i}" data-take="${i}" min="0" max="${x.qty}" step="1" value="${old ? mine ? old.qty : 0 : i === first ? 1 : 0}" required ${x.qty ? '' : 'disabled'} aria-label="從${esc(x.place)}借用的數量">`}</div>
      ${p.coded && x.qty ? codeBox(x.codes, mine ? old.codes : [], at, i) : ''}</div>`;
  }).join('') + (p.coded ? codeView(p.places.some(x => x.codes.length > MANY) ? n : 0, old?.codes) : '');
}
const taken = p => p.places.map((x, i) => {
  const codes = p.coded ? [...$('dlg-body').querySelectorAll(`[name=code][data-at="${i}"]:checked`)].map(c => c.value) : [];
  return { place: x.place, codes, n: p.coded ? codes.length : +$('f-take-' + i).value };
});
// 借出、修改登記、修改借出中的紀錄共用這張表單；每個位置存成一筆，屬於同一張單
function borrowForm(id, loanId) {
  const old = loanId && loanOf(loanId), snap = JSON.stringify(old);
  if (loanId && (!old || old.ret || old.back || (!admin && !old.pending))) return stale();
  // 修改時，先把這筆已拿走的數量算回可借數量
  const shape = () => {
    const p = part(id);
    if (!p || p.gone) return;
    const x = JSON.parse(JSON.stringify(p));
    if (old) { putBack(x, old.from, old.qty, [], old.codes); moveAcc(x, old.acc, 1); }
    return x;
  };
  const p = shape(), pre = old || !admin && nextBorrow || {};
  if (!p) return stale();
  if (!old && !free(p)) return toast('這個零件已全數借出');
  const start = old ? old.start : isoDay(), many = p.places.filter(x => x.qty).length > 1;
  backTo = cameFrom();
  panel(`${top_(old ? old.pending ? '修改登記' : '修改借出紀錄' : admin ? '借出零件' : '借用登記表')}${summary(p)}<form>
    <div class="places"><strong>${p.coded ? '選擇借出的產品編號' : '借用數量'} <small>${many ? '可以同時從多個位置拿，' : ''}共 <span id="code-n">${old ? old.qty : p.coded ? 0 : 1}</span> 個</small></strong>${takeBox(p, old)}</div>
    ${accPick(p, old?.acc)}
    ${admin && !old && lastLent ? `<div><button type="button" data-act="same-who">沿用上一筆：${esc(withUnit(lastLent.borrower, lastLent.borrowerUnit))}</button></div>` : ''}
    ${field('borrower', '借出者', pre.borrower, `list="people" ${SHORT}`, 'half')}${field('borrowerUnit', '借出者所屬單位', pre.borrowerUnit, SHORT, 'half')}
    ${admin && !old?.pending ? lenderFields(old) : ''}
    ${!admin && old?.plan ? '<p class="demo">這筆申請已被接受。修改後要重新等管理員接受。</p>' : ''}
    ${field('start', '借出日期', start, `type="date" max="${isoDay()}" ${admin && !old ? '' : 'readonly'}`, 'half')}${field('due', '預計歸還日期', pre.due || isoDay(7), `type="date" max="${yearAfter(start)}"`, 'half')}
    ${buttons(old ? '儲存修改' : admin ? '確認借出' : '送出登記')}${people()}</form>`);
  codeMode(old?.codes?.length > 1);
  // 填表期間庫存有變動：更新可借數量，剛被借走的編號取消勾選
  formLive = () => {
    const now = shape(), gone = [];
    if (!now) return wrong('這個零件剛被刪除，請關閉後重新選擇。');
    p.places.forEach((x, i) => {
      const cur = spot(now, x.place), n = cur?.qty || 0, box = $('f-take-' + i);
      $('left-' + i).textContent = n ? `可借 ${n} 個` : '已全數借出';
      if (box) {
        box.max = n;
        box.disabled = !n;
        if (+box.value > n) { gone.push(`「${x.place}」只剩 ${n} 個`); box.value = n; }
      }
      for (const c of $('dlg-body').querySelectorAll(`[name=code][data-at="${i}"]`)) {
        const out = !cur?.codes?.includes(c.value);
        if (out && c.checked) { gone.push(c.value); c.checked = false; }
        c.disabled = out;
      }
    });
    if (p.coded) countCodes(); else $('code-n').textContent = [...$('dlg-body').querySelectorAll('[data-take]')].reduce((n, x) => n + (+x.value || 0), 0);
    if (loanId && !loanOf(loanId)) return wrong(`${STALE}。`);
    if (!gone.length) return;
    lost++;
    lostAt = Date.now();
    wrong(p.coded ? `${gone.slice(0, 3).join('、')}${gone.length > 3 ? ` 等 ${gone.length} 個` : ''} 剛被借走，已取消選擇，請重新確認。` : `庫存剛有變動，${gone.join('、')}，請重新確認數量。`);
  };
  formSubmit = d => {
    if (Date.now() - lostAt < 1000) return; // 選好的東西剛被借走，先讓使用者看到說明
    const now = shape(), loan = loanId && loanOf(loanId), takes = taken(p).filter(t => t.n), n = takes.reduce((m, t) => m + t.n, 0), acc = pickedAcc();
    if (!now || JSON.stringify(loan) !== snap) return wrong(`${STALE}。`);
    if (old) d.start = old.start; else if (!admin) d.start = isoDay(); // 借出日期以登記那天為準
    const onlyAcc = old && !old.qty && acc.length; // 零件已先還，只剩配件
    if (!n && !onlyAcc) return p.coded ? wrong('請至少選擇 1 個產品編號。', 'f-code-0') : wrong('借用數量至少要 1 個。', 'f-take-0');
    const short = acc.find(a => !(now.acc.find(x => x.name === a.name)?.qty >= a.qty));
    if (short) return wrong(`配件「${short.name}」的庫存已變動，請關閉後重新選擇。`);
    const bad = takes.find(t => { const x = spot(now, t.place); return !x || x.qty < t.n || t.codes.some(c => !x.codes.includes(c)); });
    if (bad || !!now.coded !== !!p.coded) return wrong(`庫存已變動${bad ? `，「${bad.place}」目前剩 ${spot(now, bad.place)?.qty || 0} 個` : ''}，請關閉後重新選擇。`);
    const due = dueError(d.due, d.start, old?.pending || !old ? isoDay() : d.start);
    if (due) return wrong(due, 'f-due');
    if (admin && old?.plan && old.plan.time.slice(0, 10) > d.due) return wrong(`預計歸還日期不能早於約定的交付時間（${planTime(old)}）。`, 'f-due');
    const who = { borrower: d.borrower, borrowerUnit: d.borrowerUnit, start: d.start, due: d.due };
    const by = admin && !old?.pending ? giver(d, old) : { lender: '', lenderUnit: '', plan: admin ? old.plan : undefined }; // 登記時還沒有交付者；借用的人改過內容就要重新審核
    if (old) takes.sort((a, b) => (b.place === old.from) - (a.place === old.from)); // 原紀錄優先留在原本的位置
    const parts = takes.length ? takes : [{ place: old.from, codes: [], n: 0 }];
    let main;
    change(old ? `已修改 ${d.borrower} 的${old.pending ? '登記' : '借出紀錄'}` : `${d.borrower} 借走 ${n} 個「${now.name}」`, () => { // 管理員自己登記就是當場交付，不用再確認
      const real = part(id);
      if (old) { putBack(real, loan.from, loan.qty, [], loan.codes); moveAcc(real, loan.acc, 1); }
      moveAcc(real, acc, -1);
      parts.forEach((t, i) => {
        const x = spot(real, t.place), data = { from: t.place, qty: t.n, codes: t.codes, acc: i ? [] : acc, ...who, ...by }; // 配件記在第一筆
        if (t.n) x.qty -= t.n;
        if (p.coded && x) x.codes = x.codes.filter(c => !t.codes.includes(c));
        if (old && !i) Object.assign(main = loan, data);
        else {
          const made = { id: nextId([...db.loans, ...db.denied], 'L-'), partId: id, ...data, ret: null, pending: old ? old.pending : !admin };
          db.loans.push(made);
          main ||= made;
        }
      });
    }, admin, saved => {
    if (backTo?.split && parts.length > 1) { const { split } = backTo; backTo = () => split(main.id); } // 分成多個位置後要一起處理
    if (admin && !old) lastLent = who;
    if (admin || old) return closePanel();
    $('toast').hidden = true;
    formSubmit = null;
    lastSent = { borrower: d.borrower, borrowerUnit: d.borrowerUnit, due: d.due };
    const slip = sameSlip(main), codes = takes.flatMap(t => t.codes);
    panel(`${top_('登記已送出')}${unsaved(saved)}<dl><dt>零件</dt><dd><strong>${esc(now.name)}</strong>，${n} 個</dd>${codes.length ? `<dt>產品編號</dt><dd>${codesHtml(codes)}</dd>` : ''}${acc.length ? `<dt>配件</dt><dd>${esc(accText(acc))}</dd>` : ''}<dt>拿取位置</dt><dd>${takes.map(t => esc(t.place) + (takes.length > 1 ? `：${t.n} 個` : '')).join('<br>')}</dd><dt>借出者</dt><dd>${esc(withUnit(d.borrower, d.borrowerUnit))}</dd>
      <dt>借出日期範圍</dt><dd>${day(d.start)} 至 ${day(d.due)}</dd></dl><p class="demo"><strong>申請中，還沒完成借出。</strong>零件已先為你保留。管理員接受後，到「我的借用」查看交付時間和地點，領取後才算借出。</p>${kinds(slip) > 1 ? `<div><strong>同一天的借用單，共 ${kinds(slip)} 項</strong><br>${[...new Set(slip.map(l => part(l.partId).name))].map(esc).join('、')}</div>` : ''}<p>領取前要修改或取消，請到「我的借用」輸入姓名。</p><div class="acts"><button class="main" data-act="again">再登記其他零件</button><button data-act="mine">查看我的借用</button><button data-act="close">完成</button></div>`);
    });
  };
}

// 接受申請：填預計交付時間與地點；all 是整張單一次接受。已接受的可以再改時間地點
function acceptForm(loanId, all, back = cameFrom()) {
  const find = () => all ? slipOf(loanId, isAsk) : [loanOf(loanId)].filter(x => x?.pending), list = find(), l = list[0], snap = JSON.stringify(list);
  if (!l) return stale();
  const due = list.map(x => x.due).sort()[0], used = [...new Set(db.loans.map(x => x.plan?.place).filter(Boolean))];
  panel(`${top_(all ? '全部接受' : l.plan ? '更改交付時間地點' : '接受申請')}${slipHead(l)}
    <div>${list.map(x => slipRow(x, `取自 ${esc(x.from)}・預計 ${day(x.due)} 歸還`, `<div class="acts"><button data-act="modify" data-id="${x.id}">修改</button></div>`)).join('')}</div>
    <form>${field('time', '預計交付時間', l.plan?.time, `type="datetime-local" max="${due}T23:59"`)}${field('spot', '交付地點', l.plan?.place, 'list="spots-used" maxlength="40"')}
    <p class="demo">借用的人會在「我的借用」看到交付時間和地點。實際交付後，再按「確認交付」才算借出。</p>${buttons(l.plan && !all ? '儲存' : `接受 ${kinds(list)} 項申請`)}${options('spots-used', used)}</form>`);
  backTo = all ? null : back;
  here = Object.assign(() => find().length ? acceptForm(loanId, all, back) : shut(), !all && !l.plan && { split: id => acceptForm(id, true) });
  formSubmit = d => {
    const now = find(), t = new Date();
    if (JSON.stringify(now) !== snap) return wrong(`${STALE}。`);
    if (due < isoDay()) return wrong('預計歸還日期已經過了，請先按「修改」更新日期。');
    if (d.time < `${isoDay()}T${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`) return wrong('預計交付時間不能早於現在。', 'f-time');
    if (d.time.slice(0, 10) > due) return wrong(`預計交付時間不能晚於預計歸還日期（${day(due)}）。`, 'f-time');
    change(`已${l.plan && !all ? `更改 ${l.borrower} 的交付時間地點` : `接受 ${l.borrower} 的 ${kinds(now)} 項申請`}`, () => { for (const x of now) x.plan = { time: d.time, place: d.spot }; }, true, closePanel);
  };
}

function deliverForm(loanId, back = cameFrom()) {
  const l = loanOf(loanId), snap = JSON.stringify(l);
  if (!l || !isReady(l)) return stale();
  const p = part(l.partId);
  panel(`${top_('確認交付')}${summary(p)}
    <dl><dt>借出者</dt><dd><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong></dd><dt>數量</dt><dd>${l.qty} 個</dd>${l.codes?.length ? `<dt>產品編號</dt><dd><strong>${codesHtml(l.codes)}</strong></dd>` : ''}${accText(l.acc) ? `<dt>配件</dt><dd><strong>${esc(accText(l.acc))}</strong></dd>` : ''}
    <dt>拿取位置</dt><dd><div class="place">${thumb(`${p.id}|${l.from}`, l.from)}<span>${esc(l.from)}</span></div></dd><dt>借出日期</dt><dd>${day(l.start)}（登記日）</dd><dt>約定交付</dt><dd>${planTime(l)}<br>${esc(l.plan.place)}</dd></dl>
    <div><button data-act="modify" data-id="${l.id}">修改數量、編號或配件</button></div>
    <form>${lenderFields()}
    ${field('due', '預計歸還日期', l.due < isoDay() ? isoDay() : l.due, `type="date" max="${yearAfter(l.start)}"`)}
    <p class="err" id="err" role="alert"></p><div class="acts"><button class="main">確認已交付</button><button type="button" class="danger" data-act="deny" data-id="${l.id}">拒絕申請</button><button type="button" data-act="close">取消</button></div>${people()}</form>`);
  backTo = back;
  here = Object.assign(() => deliverForm(loanId, back), { split: deliverAllForm });
  formSubmit = d => {
    const loan = loanOf(loanId);
    if (JSON.stringify(loan) !== snap) return wrong(`${STALE}。`);
    const due = dueError(d.due, loan.start, isoDay());
    if (due) return wrong(due, 'f-due');
    change(`已交付 ${loan.qty} 個「${p.name}」給 ${loan.borrower}`, () => Object.assign(loan, giver(d), { due: d.due, pending: false, plan: undefined }), true, closePanel);
  };
}

const slipOf = (loanId, ok) => { const l = loanOf(loanId); return l ? sameSlip(l).filter(ok) : []; };
const slipHead = l => `<dl><dt>借出者</dt><dd><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong></dd><dt>借出日期</dt><dd>${day(l.start)}</dd></dl>`;
// 這次歸還 b 之後還剩什麼沒還
const restText = (l, b) => backText({ qty: l.qty - b.qty, acc: (l.acc || []).map(a => ({ name: a.name, qty: a.qty - (b.acc?.find(x => x.name === a.name)?.qty || 0) })) });
const slipRow = (l, note, more = '') => `<div class="loan"><div><strong>${esc(part(l.partId).name)}</strong> ${l.label || amount(l)}<br><small>${note}${codeLine(l)}${accLine(l)}</small></div>${more}</div>`;
// 同一張單的待交付一次確認；各項保留自己的預計歸還日期
function deliverAllForm(loanId) {
  const find = () => slipOf(loanId, isReady), list = find(), l = list[0], snap = JSON.stringify(list);
  if (!l) return stale();
  panel(`${top_('全部確認交付')}${slipHead(l)}
    <div>${list.map(x => slipRow(x, `取自 ${esc(x.from)}・預計 ${day(x.due)} 歸還`, `<div class="acts"><button data-act="modify" data-id="${x.id}">修改</button></div>`)).join('')}</div>
    <form>${lenderFields()}${buttons(`確認已交付 ${kinds(list)} 項`)}</form>`);
  backTo = null;
  here = () => slipOf(l.id, isReady).length ? deliverAllForm(l.id) : shut();
  formSubmit = d => {
    const now = find();
    if (JSON.stringify(now) !== snap) return wrong(`${STALE}。`);
    if (now.some(x => x.due < isoDay())) return wrong('有零件的預計歸還日期已經過了，請先按那一項的「修改」更新日期。');
    change(`已交付 ${kinds(now)} 項給 ${l.borrower}`, () => now.forEach(x => Object.assign(x, giver(d), { pending: false, plan: undefined })), true, closePanel);
  };
}

// 歸還入庫：b 是這次實際歸還的內容。沒還完的留在原本那筆，已還的另存一筆
function settle(loan, b) {
  const p = part(loan.partId), codes = b.codes || [], acc = b.acc || [], left = loan.qty - b.qty, place = samePlace(p, b.place);
  const accLeft = (loan.acc || []).map(a => ({ name: a.name, qty: a.qty - (acc.find(x => x.name === a.name)?.qty || 0) })).filter(a => a.qty > 0);
  const ret = { receiver: b.receiver, place, date: b.date, photos: [...(b.photos || [])] };
  delete loan.back;
  if (left || accLeft.length) {
    loan.qty = left;
    loan.codes = (loan.codes || []).filter(c => !codes.includes(c));
    db.loans.push({ ...loan, id: nextId([...db.loans, ...db.denied], 'L-'), qty: b.qty, codes, acc, ret });
    loan.acc = accLeft;
  } else loan.ret = ret;
  putBack(p, place, b.qty, [...ret.photos], codes);
  moveAcc(p, acc, 1);
}
const HANDOVER = '<p class="demo"><strong>還沒完成歸還。</strong>請把零件交給倉儲管理員，管理員確認後數量才會更新，在那之前仍算借出中。</p>';
const receiverField = value => admin ? field('receiver', '歸還接收人', value || '', `list="people" ${SHORT}`) : field('receiver', '歸還接收人 <small>選填，也可以由管理員確認時填</small>', '', SHORT).replace(' required', '');
// 歸還地點：放回原處或其他地點。same 是原處的說明，gone 代表原處已經不存在
const placePick = (same, other, gone, pic = '') => `<div class="places" role="radiogroup" aria-label="歸還地點"><strong>歸還地點</strong>
    <label class="pick"><input type="radio" name="back" value="same" id="f-back-same" ${gone ? 'disabled' : other ? '' : 'checked'}>${pic}<span>放回原處<br><small>${same}${gone ? '（這個位置已移除，請選其他地點）' : ''}</small></span></label>
    <label class="pick"><input type="radio" name="back" value="other" id="f-back-other" ${other || gone ? 'checked' : ''}><span>放到其他地點</span></label></div>
  <div id="other-place" ${other || gone ? '' : 'hidden'}>${field('place', '其他地點', other || '', `list="places" maxlength="40" ${other || gone ? '' : 'disabled'}`)}</div>
  <p class="demo" id="new-place" hidden>這是新的地點，會加到零件的所在位置。</p>`;
function placeEvents(parts) {
  const hint = () => { const v = $('f-place').value.trim(); $('new-place').hidden = !$('f-back-other').checked || !v || parts.every(p => spot(p, samePlace(p, v))); };
  $('f-place').oninput = hint;
  hint();
  $('f-back-same').onchange = $('f-back-other').onchange = () => {
    const other = $('f-back-other').checked;
    $('other-place').hidden = $('f-place').disabled = !other;
    hint();
    if (other) $('f-place').focus();
  };
}

// 借用的人只能登記歸還（存成 back，數量不變）；管理員確認或直接歸還時才更新數量
function returnForm(loanId) {
  const l = loanOf(loanId), snap = JSON.stringify(l);
  if (!l || l.ret || l.pending) return stale();
  if (!admin && l.back) return toast('這筆已登記歸還，請找倉儲管理員確認');
  const p = part(l.partId), lentAcc = (l.acc || []).filter(a => a.qty);
  const back = l.back, other = back && back.place !== l.from ? back.place : '';
  backTo = cameFrom();
  formPlaces = [{ photos: [...(back?.photos || [])] }];
  panel(`${top_(!admin ? '登記歸還' : back ? '確認歸還' : '歸還零件')}${summary(p)}
    ${back ? '<p class="demo">借用的人已登記歸還。請核對實物，內容不對可以直接修改，確認後數量才會更新。</p>' : ''}
    <dl><dt>借出者</dt><dd>${esc(withUnit(l.borrower, l.borrowerUnit))}</dd><dt>借出數量</dt><dd>${amount(l)}</dd>${accText(l.acc) ? `<dt>借出配件</dt><dd>${esc(accText(l.acc))}</dd>` : ''}<dt>交付者</dt><dd>${esc(giverText(l))}</dd><dt>拿取位置</dt><dd>${esc(l.from)}</dd><dt>借出日期範圍</dt><dd>${day(l.start)} 至 ${day(l.due)} ${badge(loanStatus(l))}</dd></dl>
    <form>${!l.qty ? '' : p.coded ? codePick('歸還的產品編號', l.codes, back ? back.codes : l.codes) : field('qty', `歸還數量 ${l.qty > 1 ? '<small>可分批歸還</small>' : ''}`, back ? back.qty : l.qty, `type="number" min="${lentAcc.length ? 0 : 1}" max="${l.qty}" step="1"`, 'half')}
    ${lentAcc.length ? `<div class="places"><strong>歸還的配件 <small>沒有一起還的填 0</small></strong>${lentAcc.map((a, i) => `<div class="acc"><label for="f-racc-${i}">${esc(a.name)} <small>借了 ${a.qty} 個</small></label><input type="number" id="f-racc-${i}" min="0" max="${a.qty}" step="1" value="${back ? back.acc?.find(b => b.name === a.name)?.qty || 0 : a.qty}" required></div>`).join('')}</div>` : ''}
    ${field('date', '歸還日期', back ? back.date : isoDay(), `type="date" min="${l.start}" max="${isoDay()}" ${admin ? '' : 'readonly'}`, p.coded || !l.qty || lentAcc.length ? '' : 'half')}
    ${receiverField(back?.receiver)}
    ${placePick(esc(l.from), other, !spot(p, l.from), thumb(`${p.id}|${l.from}`, l.from))}
    <div><strong>歸還地點照片</strong> <small>選填，可多張</small><div class="photos" id="photos-0" style="margin-top:6px"></div></div>${buttons(admin ? '確認歸還' : '送出歸還登記')}${back ? `<button type="button" class="danger" data-act="unback" data-id="${l.id}">退回歸還登記</button>` : ''}${people()}${places()}</form>`);
  codeMode((back ? back.codes : l.codes)?.length > 1); // 預設全部歸還，已經勾了好幾個就直接是多選
  drawPhotos(0);
  placeEvents([p]);
  formSubmit = d => {
    const loan = loanOf(loanId), codes = p.coded ? pickedCodes() : [], qty = p.coded ? codes.length : +d.qty || 0;
    const acc = lentAcc.map((a, i) => ({ name: a.name, qty: +$('f-racc-' + i).value })).filter(a => a.qty);
    if (!qty && !acc.length) return wrong(lentAcc.length ? '請至少歸還 1 個零件或配件。' : '請至少選擇 1 個要歸還的產品編號。', 'f-code-0');
    if (JSON.stringify(loan) !== snap) return wrong(`${STALE}。`);
    const b = { receiver: d.receiver, place: d.back === 'same' ? l.from : samePlace(part(l.partId), d.place), date: admin ? d.date : isoDay(), photos: formPlaces[0].photos, qty, codes, acc };
    if (!admin) {
      return change('', () => { loan.back = b; }, false, saved => {
      $('toast').hidden = true;
      formSubmit = null;
      const accLeft = lentAcc.map(a => ({ name: a.name, qty: a.qty - (acc.find(x => x.name === a.name)?.qty || 0) }));
      panel(`${top_('歸還已登記')}${unsaved(saved)}<dl><dt>零件</dt><dd><strong>${esc(p.name)}</strong>${qty ? `，${qty} 個` : ''}</dd>${acc.length ? `<dt>配件</dt><dd>${esc(accText(acc))}</dd>` : ''}${accText(accLeft) ? `<dt>還沒還的配件</dt><dd>${esc(accText(accLeft))}</dd>` : ''}${codes.length ? `<dt>產品編號</dt><dd>${codesHtml(codes)}</dd>` : ''}<dt>借出者</dt><dd>${esc(withUnit(loan.borrower, loan.borrowerUnit))}</dd>${d.receiver ? `<dt>歸還接收人</dt><dd>${esc(d.receiver)}</dd>` : ''}<dt>歸還地點</dt><dd>${esc(b.place)}</dd><dt>歸還日期</dt><dd>${day(b.date)}</dd></dl>
        ${HANDOVER}<div class="acts"><button class="main" data-act="close">完成</button></div>`);
      });
    }
    const rest = restText(loan, b);
    change(rest ? `已歸還 ${backText(b)}，還有 ${rest}借出中` : `「${p.name}」已歸還`, () => { settle(loan, b); }, true, closePanel);
  };
}
// 整張單一次歸還，每一項都是全部還完
function returnAllForm(loanId) {
  const find = () => slipOf(loanId, canReturn), list = find(), l = list[0], snap = JSON.stringify(list);
  if (!l) return stale();
  const parts = list.map(x => part(x.partId)), gone = list.some((x, i) => !spot(parts[i], x.from));
  backTo = null;
  panel(`${top_(admin ? '整張歸還' : '整張登記歸還')}${slipHead(l)}
    <div>${list.map(x => slipRow(x, `取自 ${esc(x.from)}`)).join('')}</div>
    <p class="demo">每一項都會算全部歸還。只還一部分或要附照片，請改用單項歸還。</p>
    <form>${field('date', '歸還日期', isoDay(), `type="date" min="${l.start}" max="${isoDay()}" ${admin ? '' : 'readonly'}`)}${receiverField()}
    ${placePick('每一項各自放回拿取的位置', '', gone)}${buttons(admin ? `確認歸還 ${kinds(list)} 項` : `送出 ${kinds(list)} 項歸還登記`)}${people()}${places()}</form>`);
  placeEvents(parts);
  formSubmit = d => {
    const now = find(), date = admin ? d.date : isoDay();
    if (JSON.stringify(now) !== snap) return wrong(`${STALE}。`);
    const all = x => ({ receiver: d.receiver, place: d.back === 'same' ? x.from : samePlace(part(x.partId), d.place), date, photos: [], qty: x.qty, codes: [...(x.codes || [])], acc: (x.acc || []).filter(a => a.qty).map(a => ({ ...a })) });
    if (admin) {
      return change(`${l.borrower} 已歸還 ${kinds(now)} 項`, () => { now.forEach(x => settle(x, all(x))); }, true, closePanel);
    }
    change('', () => { now.forEach(x => { x.back = all(x); }); }, false, saved => {
    $('toast').hidden = true;
    formSubmit = null;
    panel(`${top_('歸還已登記')}${unsaved(saved)}${slipHead(l)}<div>${now.map(x => slipRow(x, `放到 ${esc(x.back.place)}`)).join('')}</div>${HANDOVER}<div class="acts"><button class="main" data-act="close">完成</button></div>`);
    });
  };
}
// 同一張單已登記的歸還一次確認，各項照登記的內容入庫
function confirmAllForm(loanId) {
  const find = () => slipOf(loanId, x => x.back), list = find(), l = list[0], snap = JSON.stringify(list);
  if (!l) return stale();
  backTo = null;
  panel(`${top_('全部確認歸還')}${slipHead(l)}<p class="demo">請核對實物。有一項內容不對，請關閉後用那一項的「確認歸還」修改。</p>
    <div>${list.map(x => slipRow({ ...x, label: x.back.qty ? `${x.back.qty} 個` : '只還配件', codes: x.back.codes, acc: x.back.acc }, `${day(x.back.date)} 登記歸還，放到 ${esc(x.back.place)}${restText(x, x.back) ? `<br><strong>還沒還：${esc(restText(x, x.back))}</strong>` : ''}`)).join('')}</div>
    <form>${receiverField(list.find(x => x.back.receiver)?.back.receiver)}${buttons(`確認歸還 ${kinds(list)} 項`)}${people()}</form>`);
  formSubmit = d => {
    const now = find();
    if (JSON.stringify(now) !== snap) return wrong(`${STALE}。`);
    const open = kinds(now.filter(x => restText(x, x.back)));
    change(`已確認 ${l.borrower} 歸還 ${kinds(now)} 項${open ? `，其中 ${open} 項還沒全部還完` : ''}`, () => { now.forEach(x => settle(x, { ...x.back, receiver: d.receiver })); }, true, closePanel);
  };
}

function loginForm(next = 'manage') {
  backTo = null;
  const demo = !online && adminOf(DEMO_ADMIN.account)?.password === DEMO_ADMIN.password; // 改過密碼就不再提示
  panel(`${top_('管理員登入')}<form data-free>${field('account', '帳號')}${field('password', '密碼', '', 'type="password"')}
    ${demo ? `<p class="demo">測試帳號 <strong>${DEMO_ADMIN.account}</strong>，密碼 <strong>${DEMO_ADMIN.password}</strong></p>` : ''}${buttons('登入')}</form>`);
  formSubmit = async d => {
    if (online) {
      try { await api('login', { account: d.account, password: d.password }); } catch (e) { return wrong(e.status ? e.message : '連不上後台，請稍後再試。', 'f-password'); }
      wake();
      await pull(true);
      if (admin) location.hash = next;
      return;
    }
    const who = adminOf(d.account);
    if (!who || d.password !== who.password) return wrong('帳號或密碼不正確。', 'f-password');
    setAdmin(who.account);
    location.hash = next;
  };
}
function setAdmin(account) {
  me = account;
  nextBorrow = lastSent = lastLent = null;
  admin = !!account;
  if (!online) sessionStorage.setItem('warehouse-admin', account);
  undoData = null;
  fresh = { ask: [], back: [] };
  $('toast').hidden = true;
  for (const id of ['back-q', 'project-q', 'find-q', 'man-q', 'man-project', 'man-dept', 'pro-q']) $(id).value = ''; // 換人使用時不留下前一個人的搜尋
  Object.assign(ui, { project: '', dept: '', tab: 'all', shown: PAGE });
  shut();
  render();
}

// 照片檢視
let gallery = { list: [], at: 0, text: '' };
function showPhoto(step) {
  const { list, text } = gallery, z = $('zoom');
  gallery.at = (gallery.at + step + list.length) % list.length;
  z.querySelector('img').src = src(list[gallery.at]);
  z.querySelector('p').textContent = text + (list.length > 1 ? `（${gallery.at + 1}／${list.length}）` : '');
  z.querySelectorAll('[data-act=prev],[data-act=next]').forEach(b => { b.hidden = list.length < 2; });
}

/* ---------- 提示與事件 ---------- */
function toast(text, undo) {
  const t = $('toast');
  // 面板開啟時外層元素無法點擊，所以提示要放進面板裡；面板關閉時再移回頁面
  t.innerHTML = `<span>${esc(text)}</span>${undo ? '<button data-act="undo">復原</button>' : ''}`;
  t.hidden = false;
  placeToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, undo ? 15000 : 7000);
}
const placeToast = () => ($('dlg').open ? $('dlg') : document.body).append($('toast'));

const afterAct = () => { if ($('dlg').open) formSubmit ? closePanel() : here?.(); }; // 在面板裡按了按鈕之後
const actions = {
  // 再點一次已選的項目會取消選擇
  group: b => { const { key, v } = b.dataset; ui[key] = ui[key] === v ? '' : v; render(); },
  everything: () => { ui.project = ui.dept = $('project-q').value = ''; render(); },
  tab: b => { ui.tab = b.dataset.v; ui.shown = PAGE; render(); },
  month: b => {
    const [y, m] = (ui.month || isoDay().slice(0, 7)).split('-').map(Number), n = y * 12 + m - 1 + +b.dataset.v;
    ui.month = +b.dataset.v ? `${Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, '0')}` : '';
    render();
  },
  day: b => dayPanel(b.dataset.id),
  more: () => { ui.shown += PAGE; render(); },
  clear: () => { ui.tab = 'all'; ui.shown = PAGE; for (const i of ['man-q', 'man-project', 'man-dept']) $(i).value = ''; render(); },
  detail: b => detail(b.dataset.id),
  add: () => partForm(),
  edit: b => partForm(b.dataset.id),
  borrow: b => borrowForm(b.dataset.id),
  modify: b => {
    const l = loanOf(b.dataset.id);
    if (!l) return stale();
    if (keepText()) borrowForm(l.partId, l.id);
  },
  'same-who': () => { for (const k of ['borrower', 'borrowerUnit', 'due']) $('f-' + k).value = lastLent[k]; dirty = true; },
  mine: () => { $('back-q').value = lastSent.borrower; nextBorrow = null; shut(); location.hash = 'back'; }, // 換頁時會重畫
  'return-all': b => returnAllForm(b.dataset.id),
  'confirm-all': b => confirmAllForm(b.dataset.id),
  'deliver-all': b => deliverAllForm(b.dataset.id),
  again: () => { nextBorrow = lastSent; closePanel(); render(); },
  fresh: () => { nextBorrow = null; render(); },
  acc: () => { formAcc.push({ name: '', qty: 1, out: 0 }); drawAcc(); $('f-acc-name-' + (formAcc.length - 1)).focus(); },
  unacc: b => { dirty = true; formAcc.splice(+b.dataset.i, 1); drawAcc(); },
  'codes-multi': b => { codeMode(true); findCodes(b.dataset.at); $('dlg-body').querySelector(`.code-tools[data-at="${b.dataset.at}"] [data-tool=from]`).focus(); },
  'codes-range': b => pickRange(b.dataset.at),
  'codes-all': b => setCodes(codeTools(b.dataset.at).labels.filter(x => !x.hidden), true),
  'codes-none': b => { setCodes(codeTools(b.dataset.at).labels, false); },
  accept: b => acceptForm(b.dataset.id),
  'accept-all': b => acceptForm(b.dataset.id, true),
  // 拒絕後零件放回庫存，紀錄留著讓借用的人看得到
  deny: b => {
    const find = () => { const x = loanOf(b.dataset.id); return x?.pending ? x : null; };
    let l = find();
    if (!l) return stale();
    if (!sure(`確定要拒絕這筆申請嗎？\n\n借出者：${withUnit(l.borrower, l.borrowerUnit)}\n零件：${part(l.partId).name}，${amount(l)}\n\n拒絕後零件會放回庫存，借用的人會看到「申請拒絕」。`)) return;
    l = find(); // 詢問期間可能已在其他視窗處理
    if (!l) return stale();
    change(`已拒絕 ${l.borrower} 的申請，數量放回 ${l.from}`, () => {
      putBack(part(l.partId), l.from, l.qty, [], l.codes);
      moveAcc(part(l.partId), l.acc, 1);
      db.loans = db.loans.filter(x => x !== l);
      db.denied.push({ ...l, pending: false, plan: undefined, denied: isoDay() });
    }, true, afterAct);
  },
  deliver: b => deliverForm(b.dataset.id),
  return: b => returnForm(b.dataset.id),
  close: () => {
    if (!keepText()) return;
    if (!admin && !formSubmit && nextBorrow) { nextBorrow = null; render(); } // 按「完成」就結束這個人的連續登記
    closePanel();
  },
  'project-add': () => projectForm(),
  'project-edit': b => projectForm(b.dataset.id),
  'project-parts': b => { ui.project = b.dataset.id; ui.dept = ''; $('project-q').value = $('find-q').value = ''; location.hash = 'find'; },
  'project-delete': b => {
    const code = b.dataset.id, n = live().filter(p => p.project === code).length;
    if (n) return toast(`${code} 還有 ${n} 項零件，請先把零件改到其他專案或「${NONE}」`);
    change(`已刪除專案 ${code}`, () => { db.projects = db.projects.filter(x => x.code !== code); });
  },
  'dept-add': () => deptForm(),
  'dept-edit': b => deptForm(b.dataset.id),
  'dept-parts': b => { ui.dept = b.dataset.id; ui.project = ''; $('project-q').value = $('find-q').value = ''; location.hash = 'find'; },
  'dept-delete': b => {
    const name = b.dataset.id, n = live().filter(p => p.dept === name).length;
    if (n) return toast(`${name}還有 ${n} 項零件，請先把零件改到其他部門或「${NONE}」`);
    change(`已刪除部門「${name}」`, () => { db.depts = db.depts.filter(x => x !== name); });
  },
  'admin-add': () => adminForm(),
  'admin-edit': b => adminForm(b.dataset.id),
  'admin-delete': b => {
    const x = adminOf(b.dataset.id);
    if (!x || x.account === me) return toast('不能刪除自己的帳號');
    change(`已刪除管理員「${x.name}」`, () => { db.admins = db.admins.filter(y => y !== x); });
  },
  login: () => loginForm(),
  logout: async () => {
    if (online) try { await api('logout', {}); } catch { return toast('連不上後台，還沒有登出'); }
    history.replaceState(null, '', '#find'); setAdmin(''); // 先離開管理頁，才不會又跳出登入視窗
    if (online) { ver = -1; db = { ...db, loans: [], admins: [] }; render(); wake(); } // 管理員才能看的內容馬上清掉，再重新取得
  },
  place: () => { formPlaces.push({ place: '', qty: 1, photos: [], text: '' }); drawPlaces(); $('f-place-' + (formPlaces.length - 1)).focus(); },
  unplace: b => { dirty = true; formPlaces.splice(+b.dataset.i, 1); drawPlaces(); },
  unphoto: b => { dirty = true; formPlaces[+b.dataset.i].photos.splice(+b.dataset.n, 1); drawPhotos(+b.dataset.i); },
  fake: b => {
    const i = +b.dataset.i;
    dirty = true;
    formPlaces[i].photos.push({ kind: 'box', label: ($('f-place-' + i) || $('f-place')).value.trim() || '示意照片' });
    drawPhotos(i); wrong('');
  },
  cancel: b => {
    const find = () => { const x = loanOf(b.dataset.id); return x && !x.ret && (admin || x.pending) ? x : null; };
    let l = find();
    if (!l) return stale();
    if (!admin) {
      if (!sure(`確定要取消「${part(l.partId).name}」的登記嗎？`)) return;
      l = find();
      if (!l) return stale();
    }
    change(admin ? `已取消 ${l.borrower} 的登記，數量放回 ${l.from}` : '已取消登記', () => {
      putBack(part(l.partId), l.from, l.qty, [], l.codes);
      moveAcc(part(l.partId), l.acc, 1);
      db.loans = db.loans.filter(x => x !== l);
    }, admin, afterAct);
  },
  // 退回後這筆仍是借出中，借用的人可以重新登記
  unback: b => {
    let l = loanOf(b.dataset.id);
    if (!l?.back) return stale();
    if (!admin) {
      if (!sure(`確定要取消「${part(l.partId).name}」的歸還登記嗎？`)) return;
      l = loanOf(b.dataset.id);
      if (!l?.back) return stale();
    }
    change(admin ? `已退回 ${l.borrower} 的歸還登記，仍算借出中` : '已取消歸還登記，仍算借出中', () => { delete l.back; }, admin, afterAct);
  },
  delete: b => {
    const p = part(b.dataset.id);
    if (!p || p.gone) return stale();
    if (openLoans(p.id).length) return toast('還有借出中或待交付的數量，處理完才能刪除');
    const kept = [...db.loans, ...db.denied].some(l => l.partId === p.id);
    shut();
    change(`已刪除「${p.name}」${kept ? '，借還紀錄仍保留' : ''}`, () => {
      if (kept) p.gone = true; else db.parts = db.parts.filter(x => x !== p);
    });
  },
  reset: () => { // 管理員帳號保留
    if (sure('確定要還原範例資料嗎？目前的零件、專案、部門和借還紀錄都會被清掉。')) change('已還原範例資料', () => { db = { ...sampleData(), admins: db.admins }; });
  },
  undo: () => {
    if (!undoData || !keepText() || !undoData) return;
    if (online) return undoOnline();
    db = JSON.parse(undoData);
    undoData = null;
    save();
    shut();
    render();
    toast('已復原');
  },
  see: b => {
    if (!keepText()) return;
    fresh[b.dataset.v] = [];
    shut();
    actions.clear();
    ui.tab = b.dataset.v;
    if (location.hash === '#manage') render(); else location.hash = 'manage'; // 換頁時會重畫
    scrollTo(0, 0);
  },
  seen: b => { fresh[b.dataset.v] = []; drawNews(); },
  export: exportData,
  import: () => $('import-file').click(),
  zoom: b => {
    const list = photosOf(b.dataset.ref);
    if (!list.length) return toast('這張照片已在其他視窗更新，請重新查看');
    gallery = { list, at: +b.dataset.at, text: b.dataset.text };
    showPhoto(0);
    $('zoom').showModal();
  },
  prev: () => showPhoto(-1),
  next: () => showPhoto(1),
  unzoom: () => $('zoom').close(),
};
// 沒登入時只允許這些操作。這只是介面上的限制，真正的權限由後台檢查。
const PUBLIC = ['codes-multi', 'codes-range', 'codes-all', 'codes-none', 'group', 'everything', 'borrow', 'modify', 'cancel', 'return', 'return-all', 'unback', 'mine', 'again', 'fresh', 'fake', 'unphoto', 'close', 'login', 'zoom', 'unzoom', 'prev', 'next'];
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (busy) return e.preventDefault(); // 正在送出
  if (b) {
    if (e.detail > 1 && b.closest('#dlg') && Date.now() - panelAt < 500) return e.preventDefault(); // 連按兩下時，第二下不要點到剛換上的畫面
    if (b.closest('label')) e.preventDefault(); // 點照片放大時不要切換選項
    sync();
    if (admin || PUBLIC.includes(b.dataset.act)) actions[b.dataset.act](b);
    return;
  }
  if (e.target === $('zoom')) $('zoom').close();
  if (e.target === $('dlg') && !formSubmit && e.clientX < $('dlg').getBoundingClientRect().left) actions.close(); // 填表中點背景不關閉，避免誤觸遺失內容
});
document.addEventListener('submit', e => {
  e.preventDefault();
  if (busy) return;
  const d = Object.fromEntries([...new FormData(e.target)].map(([k, v]) => [k, typeof v === 'string' && e.target.elements[k]?.tagName !== 'SELECT' ? clean(v) : v]));
  const blank = [...e.target.querySelectorAll('input[required]:enabled, select[required]')].find(i => !clean(i.value));
  if (blank) return wrong('請填寫所有欄位。', blank.id);
  if (formPlaces.some(x => reading.get(x)) && e.target.querySelector('.photos')) return wrong('照片還在處理，請等照片出現後再送出。');
  sync();
  formSubmit?.(d);
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'import-file') { if (t.files[0]) importData(t.files[0]); t.value = ''; return; }
  if (t.type === 'file' && t.files[0]) readPhotos(+t.dataset.i, [...t.files]);
  if ('pick' in t.dataset) {
    syncPicks();
    if (t.value === OTHER) $(t.id + '-new').focus();
  }
  if (t.name === 'code' && t.type === 'checkbox') {
    if (t.checked && single()) { uncheckAll(); t.checked = true; }
    countCodes();
  }
  if ('acc' in t.dataset) $('f-accq-' + t.dataset.acc).disabled = !t.checked;
  if (t.id === 'f-coded') { formCoded = t.checked; drawPlaces(); }
});
document.addEventListener('input', e => {
  if (formSubmit && !e.target.dataset.tool && e.target.closest('#dlg form:not([data-free])')) dirty = true;
  if ('take' in e.target.dataset) $('code-n').textContent = [...document.querySelectorAll('[data-take]')].reduce((n, x) => n + (+x.value || 0), 0);
  if (e.target.dataset.a) formAcc[+e.target.dataset.i][e.target.dataset.a] = e.target.value;
  if (e.target.dataset.k) formPlaces[+e.target.dataset.i][e.target.dataset.k] = e.target.value;
  if (e.target.dataset.k === 'text') {
    const i = e.target.dataset.i, x = formPlaces[+i];
    $('codes-n-' + i).textContent = splitCodes(x.text, x.old?.codes).length;
    $('codes-view-' + i).innerHTML = typedView(x);
  }
  if (e.target.dataset.tool === 'find') findCodes(e.target.closest('.code-tools').dataset.at);
});
// 在搜尋與範圍欄位按 Enter 是勾選，不是送出表單
document.addEventListener('keydown', e => {
  const k = e.target.dataset?.tool;
  if (!k || e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  const { at } = e.target.closest('.code-tools').dataset;
  if (k !== 'find') return pickRange(at);
  if (single()) return;
  const { val, say, labels } = codeTools(at), hit = val('find') ? exactCode(labels, val('find')) : [];
  if (hit.length) { setCodes(hit, true); say(`已勾選 ${hit[0].textContent}`); }
});
$('zoom').addEventListener('keydown', e => {
  if (e.key === 'ArrowLeft') showPhoto(-1);
  if (e.key === 'ArrowRight') showPhoto(1);
});
// 游標停在數量欄位時捲動頁面，不要讓瀏覽器跟著改數量
document.addEventListener('wheel', e => { if (e.target.type === 'number' && e.target === document.activeElement) e.target.blur(); }, { passive: true });
// 同一台電腦開兩個分頁（管理員與借用者）時同步資料
addEventListener('storage', e => { if (e.key === KEY) sync(); });
// Esc：填過的表單先詢問。在 keydown 攔截，連按兩次才不會被瀏覽器直接關掉
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.isComposing && $('dlg').open && !$('zoom').open) { e.preventDefault(); actions.close(); } });
$('dlg').addEventListener('cancel', e => { if (e.target === $('dlg')) { e.preventDefault(); actions.close(); } });
$('dlg').addEventListener('close', () => { if (!$('dlg').open) { backTo = here = formSubmit = formLive = null; dirty = false; } placeToast(); });
addEventListener('beforeunload', e => { if (dirty && $('dlg').open) e.preventDefault(); });
$('find-q').oninput = render;
$('man-q').oninput = $('man-project').oninput = $('man-dept').onchange = () => { ui.shown = PAGE; render(); };
$('pro-q').oninput = $('back-q').oninput = $('cal-q').oninput = render;
$('project-q').oninput = () => { ui.project = ''; render(); };
addEventListener('hashchange', () => {
  if ($('dlg').open && !dirty) shut();
  if (location.hash !== '#back') $('back-q').value = ''; // 共用電腦時，下一個人不會看到前一個人的紀錄
  render();
  scrollTo(0, 0);
});
if (online) {
  $('foot').textContent = '資料存放在後台。';
  $('import-btn').hidden = false;
  $('data-note').textContent = '匯出會下載所有零件、借還紀錄和照片，不含管理員帳號。匯入會取代後台目前的內容；示範版裡的資料，也是先在示範版匯出，再到這裡匯入。';
  listen();
  document.addEventListener('visibilitychange', wake);
} else render();
// 網頁整夜開著時，換日後更新逾期狀態
let today = isoDay();
setInterval(() => { if (today !== isoDay()) { today = isoDay(); render(); } }, 60000);
startPhotos().catch(() => {}); // 不能用時照片仍存在資料裡
