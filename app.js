const KEY = 'warehouse-prototype-v2';
const OLD_KEY = 'warehouse-prototype-v1';
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const src = p => typeof p === 'string' ? p : samplePhoto(p);
const day = s => s.replaceAll('-', '/');

let db = load();
let undoData = null;
let toastTimer;
let formPlaces = [];     // 目前表單中的位置與照片；歸還表單只用第一筆的照片
// 登入狀態只在這個分頁有效，存的是帳號；'1' 是只有一位管理員時的舊格式
let me = sessionStorage.getItem('warehouse-admin') || '';
if (me === '1') me = DEMO_ADMIN.account;
const adminOf = account => db.admins.find(x => sameText(x.account, account));
let admin = !!me && db.admins.some(x => x.account === me);
let formCoded = false;    // 目前編輯的零件是否逐一編號
let formAcc = [];         // 零件表單中的配件
let lastSent = null;      // 剛送出的登記，按「再登記其他零件」時沿用姓名與單位
let nextBorrow = null;
let formSubmit = null;    // 目前表單的送出處理
let backTo = null;        // 表單關閉後要回到哪個零件明細
const ui = { project: '', dept: '', tab: 'all' };

function load() {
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
  addCodes(data);
  for (const p of data.parts) p.acc ??= sampleAcc(p.name); // 加入配件功能之前存的零件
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
  try { localStorage.setItem(KEY, JSON.stringify(db)); return true; } catch { return false; }
}
// 所有資料異動都走這裡，才能統一提供「復原」
function change(message, fn, undo = true) {
  undoData = JSON.stringify(db);
  fn();
  const saved = save();
  render();
  toast(saved ? message : message + '（瀏覽器空間不足，重新整理後會遺失）', undo);
}

/* ---------- 計算 ---------- */
const part = id => db.parts.find(p => p.id === id);
// 還沒結束的紀錄，包含待交付
const openLoans = id => db.loans.filter(l => l.partId === id && !l.ret);
const sumQty = list => list.reduce((n, l) => n + l.qty, 0);
const lent = id => sumQty(openLoans(id).filter(l => !l.pending));
const held = id => sumQty(openLoans(id).filter(l => l.pending)); // 待交付：已保留，還沒借出
const free = p => p.places.reduce((n, x) => n + x.qty, 0); // 各位置的在庫合計
const total = p => free(p) + lent(p.id) + held(p.id);
const spot = (p, name) => p.places.find(x => x.place === name);
const codesOf = p => p.places.flatMap(x => x.codes || []); // 在庫的產品編號
const shortCodes = list => list.slice(0, 3).join('、') + (list.length > 3 ? ` 等 ${list.length} 個` : '');
const names = p => p.places.map(x => x.place).join(' ');
// 把數量放回某個位置；位置不存在就新增
function putBack(p, place, qty, photos = [], codes = []) {
  if (!qty) return; // 只還配件
  const x = spot(p, place);
  if (!x) return p.places.push({ place, qty, photos, codes });
  x.qty += qty;
  x.codes = [...(x.codes || []), ...codes];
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
const slipKey = l => [l.borrower, l.borrowerUnit || '', l.start].join('|').toLowerCase().replace(/\s/g, '');
const sameSlip = l => db.loans.filter(x => slipKey(x) === slipKey(l));
const countSlips = list => new Set(list.map(slipKey)).size;
function groupSlips(list, keyOf = slipKey) {
  const map = new Map();
  for (const x of list) map.has(keyOf(x)) ? map.get(keyOf(x)).push(x) : map.set(keyOf(x), [x]);
  return [...map.values()];
}
const isLate = l => !l.ret && !l.pending && l.due < (l.back?.date || isoDay());
const nextId = (list, prefix) => prefix + String(Math.max(0, ...list.map(x => +x.id.slice(2))) + 1).padStart(4, '0');
const NONE = '不歸屬'; // 只用在畫面上；資料存空字串，所以不會出現在分類清單，也搜尋不到
const uniq = key => [...new Set(db.parts.map(p => p[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
const OTHER = '__other'; // 下拉選單的「其他」
const sameText = (a, b) => a.toUpperCase() === b.toUpperCase();
const projectName = code => db.projects.find(x => x.code === code)?.name || '';
const projectExists = code => db.projects.some(x => x.code === code);
const projectText = code => `${code} ${projectName(code)}`.trim();
const owner = p => [p.project, p.dept].filter(Boolean).join('・'); // 不歸屬的那一項不顯示
const projectHas = (q, code) => !!code && has(q, code, projectName(code));
const has = (q, ...fields) => q.toLowerCase().split(/\s+/).every(w => fields.join(' ').toLowerCase().includes(w));

function partStatus(p) {
  const loans = openLoans(p.id);
  if (loans.some(isLate)) return ['late', '有逾期未還'];
  if (loans.some(l => l.back)) return ['wait', '待確認歸還'];
  if (held(p.id)) return ['wait', `待交付 ${held(p.id)}`];
  if (loans.length) return ['out', lent(p.id) ? `借出 ${lent(p.id)}` : '配件借出中'];
  return ['in', '全數在庫'];
}
function loanStatus(l) {
  if (!l) return ['in', '在庫'];
  if (l.pending) return ['wait', '待交付'];
  if (l.ret) return ['done', '已歸還'];
  if (l.back) return ['wait', '待確認歸還'];
  if (isLate(l)) return ['late', `逾期 ${Math.round((Date.parse(isoDay()) - Date.parse(l.due)) / 864e5)} 天`];
  return ['out', l.due === isoDay() ? '今天到期' : '借出中'];
}
const badge = ([c, t]) => `<span class="st ${c}">${t}</span>`;
// ref 指向一組照片：「零件編號|位置」或借用編號
const photosOf = ref => ref.startsWith('L-') ? (l => (l?.ret || l?.back)?.photos || [])(db.loans.find(l => l.id === ref)) : spot(part(ref.split('|')[0]), ref.slice(ref.indexOf('|') + 1))?.photos || [];
function thumb(ref, text, at) {
  const list = photosOf(ref);
  if (!list.length) return '<span class="nopic">無照片</span>';
  return `<button type="button" class="pic" data-act="zoom" data-ref="${esc(ref)}" data-at="${at || 0}" data-text="${esc(text)}" aria-label="放大照片：${esc(text)}"><img src="${esc(src(list[at || 0]))}" alt="">${at === undefined && list.length > 1 ? `<i>${list.length} 張</i>` : ''}</button>`;
}
const placeCell = (ref, place, note = '') => `<div class="place">${thumb(ref, place)}<span>${esc(place)}${note}</span></div>`;

/* ---------- 找零件 ---------- */
function renderFind() {
  const pq = $('project-q').value.trim(), q = $('find-q').value.trim();
  if (ui.project && !uniq('project').includes(ui.project)) ui.project = '';
  if (ui.dept && !uniq('dept').includes(ui.dept)) ui.dept = '';
  const inProject = p => ui.project ? p.project === ui.project : !pq || projectHas(pq, p.project);
  const inDept = p => !ui.dept || p.dept === ui.dept;
  // 每組的數字會依另一組的選擇計算，點下去就是看到的零件數
  const draw = (key, all, values, pool, sub) => {
    const item = (v, name, note, n) => `<button data-act="group" data-key="${key}" data-v="${esc(v)}" aria-pressed="${ui[key] === v}"><span>${esc(name)}</span>${note ? `<small>${esc(note)}</small>` : ''}<b>${n} 項</b></button>`;
    $(key + '-groups').innerHTML = values.length ? item('', all, '', pool.length) + values.map(v => item(v, v, sub(v), pool.filter(p => p[key] === v).length)).join('') : '<p class="none">找不到符合的專案</p>';
  };
  draw('project', pq ? '全部符合的專案' : '全部專案', uniq('project').filter(v => !pq || projectHas(pq, v)), db.parts.filter(p => inDept(p) && (!pq || projectHas(pq, p.project))), projectName);
  draw('dept', '全部部門', uniq('dept'), db.parts.filter(inProject), () => '');
  const picked = [ui.project ? projectText(ui.project) : pq && `專案符合「${pq}」`, ui.dept].filter(Boolean);
  $('group-title').textContent = picked.join('・') || '全部零件';
  const list = db.parts.filter(p => inProject(p) && inDept(p) && has(q, p.name, p.id, names(p), p.project, projectName(p.project), p.dept, codesOf(p).join(' '), p.acc.map(a => a.name).join(' ')));
  $('cards').innerHTML = list.map(p => `<button class="card" data-act="${admin ? 'detail' : 'borrow'}" data-id="${p.id}" ${admin || free(p) ? '' : 'disabled'}>
    <img src="${esc(src(p.places[0].photos[0] || { kind: 'box', label: '無照片' }))}" alt="所在位置照片">
    <div><strong>${esc(p.name)}</strong><span>${esc(p.places[0].place)}${p.places.length > 1 ? ` 等 ${p.places.length} 處` : ''}</span><small>${esc(owner(p))}</small>
    <span class="qty"><span>可借 <b>${free(p)}</b>${admin ? '／' + total(p) : ''}</span>${badge(admin ? partStatus(p) : free(p) ? ['in', '可登記'] : ['done', '已全數借出'])}</span></div></button>`).join('') ||
    `<div class="empty"><p>${picked.length ? '這個分類裡' : ''}找不到符合的零件</p>${picked.length ? `<button data-act="everything">${q ? '改搜尋全部零件' : '顯示全部零件'}</button>` : ''}</div>`;
}

const backText = b => [b.qty && `${b.qty} 個`, accText(b.acc)].filter(Boolean).join('、');
/* ---------- 登記歸還 ---------- */
function renderBack() {
  const q = $('back-q').value.trim();
  const list = db.loans.filter(l => !l.ret && !l.pending).map(l => [l, part(l.partId)])
    .filter(([l, p]) => has(q, l.borrower, l.borrowerUnit || '', p.name, l.from, (l.codes || []).join(' '), accText(l.acc))).sort((a, b) => !!a[0].back - !!b[0].back || a[0].due.localeCompare(b[0].due));
  const item = ([l, p]) => `<div class="loan"><div><strong>${esc(p.name)}</strong><span>${amount(l)} ${badge(loanStatus(l))}</span>
    <small>預計 ${day(l.due)} 歸還・取自 ${esc(l.from)}${codeLine(l)}${accLine(l)}</small></div>
    ${l.back ? `<small>已登記歸還 ${backText(l.back)}，請把零件交給倉儲管理員確認。</small>` : `<div class="acts"><button class="main" data-act="return" data-id="${l.id}">登記歸還</button></div>`}</div>`;
  $('back-rows').innerHTML = groupSlips(list, x => slipKey(x[0])).map(g => `<section class="slip"><h2>${esc(withUnit(g[0][0].borrower, g[0][0].borrowerUnit))}</h2><p>${day(g[0][0].start)} 借出，共 ${g.length} 項</p>${g.map(item).join('')}</section>`).join('') ||
    `<div class="empty"><p>${q ? '找不到符合的借出紀錄' : '目前沒有借出中的零件'}</p></div>`;
}

/* ---------- 管理 ---------- */
const TABS = {
  all: ['全部', () => true],
  in: ['在庫', l => !l],
  wait: ['待交付', l => l && l.pending],
  back: ['待確認歸還', l => l && l.back],
  out: ['借出中', l => l && !l.ret && !l.pending],
  late: ['逾期', l => l && isLate(l)],
  done: ['已歸還', l => l && l.ret],
};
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
  const rows = db.parts.flatMap(p => {
    const loans = db.loans.filter(l => l.partId === p.id).reverse();
    return [...(free(p) || !openLoans(p.id).length ? [[p, null]] : []), ...loans.map(l => [p, l])];
  }).filter(([p, l]) => (!pj || projectHas(pj, p.project)) && (!dp || p.dept === dp) &&
    has(q, p.name, p.id, projectText(p.project), l ? l.from : names(p), l?.borrower || '', l?.borrowerUnit || '', l?.lender || '', l?.lenderUnit || '', (l?.ret || l?.back)?.receiver || '', (l?.ret || l?.back)?.place || '', (l ? l.codes || [] : codesOf(p)).join(' '), (l ? l.acc || [] : p.acc).map(a => a.name).join(' ')));
  const rank = l => l?.pending || l?.back ? -1 : !l ? 2 : l.ret ? 3 : isLate(l) ? 0 : 1;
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
      `<button class="link" data-act="detail" data-id="${p.id}">${esc(p.name)}</button><small>${esc(owner(p))}</small>${accText(l ? l.acc : p.acc) ? `<small>配件：${esc(accText(l ? l.acc : p.acc))}</small>` : ''}`,
      `${l ? l.qty : free(p)}<small>總數 ${total(p)}</small>${l?.back ? `<small>登記歸還 ${esc(backText(l.back))}</small>` : ''}`,
      p.coded ? esc(shortCodes(l ? l.codes : codesOf(p))) : none,
      l ? placeCell(`${p.id}|${l.from}`, l.from) : `<div class="places">${p.places.map(x => placeCell(`${p.id}|${x.place}`, x.place, `<small>${x.qty} 個</small>`)).join('')}</div>`,
      l ? who(l.borrower, l.borrowerUnit) : none,
      l ? who(l.lender, l.lenderUnit) : none,
      l ? `<span class="who">${day(l.start)} 至</span><br><span class="who">${day(l.due)}</span>` : none,
      l?.ret ? `${esc(l.ret.receiver)}<small>${day(l.ret.date)}</small>` : l?.back?.receiver ? `${esc(l.back.receiver)}<small>待確認</small>` : none,
      l?.ret ? placeCell(l.id, l.ret.place) : l?.back ? placeCell(l.id, l.back.place, '<small>待確認</small>') : none,
      badge(loanStatus(l)),
      !l ? `<button data-act="borrow" data-id="${p.id}" ${free(p) ? '' : 'disabled'}>借出</button>` : l.ret ? '' : l.pending ? `<div class="acts"><button class="main" data-act="deliver" data-id="${l.id}">確認交付</button><button class="danger" data-act="cancel" data-id="${l.id}">刪除</button></div>` : `<button class="main" data-act="return" data-id="${l.id}">${l.back ? '確認歸還' : '歸還'}</button>`,
    ];
    return '<tr>' + cells.map((c, i) => `<td data-l="${heads[i] || ''}"${[4, 5, 7].includes(i) ? ' class="who"' : ''}>${c}</td>`).join('') + '</tr>';
  };
  const slip = list => {
    const l = list[0][1], all = sameSlip(l), wait = all.filter(x => x.pending).length;
    return `<tbody class="slip"><tr class="slip-head"><td colspan="${heads.length + 1}"><div><span><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> ${day(l.start)} 的借用單，共 ${all.length} 項${list.length < all.length ? `，目前顯示 ${list.length} 項` : ''}</span>
      ${wait > 1 ? `<button class="main" data-act="deliver-all" data-id="${l.id}">全部確認交付（${wait} 項）</button>` : ''}</div></td></tr>${list.map(row).join('')}</tbody>`;
  };
  $('rows').innerHTML = show.length
    ? `<table><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}<th></th></tr></thead>${groupSlips(show, ([p, l]) => l ? slipKey(l) : p.id).map(g => g[0][1] ? slip(g) : `<tbody>${row(g[0])}</tbody>`).join('')}</table>`
    : '<div class="empty"><p>沒有符合條件的紀錄</p><button data-act="clear">清除篩選</button></div>';
}

/* ---------- 專案 ---------- */
function renderProjects() {
  const q = $('pro-q').value.trim();
  const list = db.projects.filter(x => has(q, x.code, x.name)).sort((a, b) => a.code.localeCompare(b.code, 'zh-Hant'));
  $('project-rows').innerHTML = list.length ? `<table><thead><tr><th>專案編號</th><th>專案名稱</th><th>零件</th><th></th></tr></thead><tbody>${list.map(x => {
    const n = db.parts.filter(p => p.project === x.code).length, id = esc(x.code);
    return `<tr><td><strong>${id}</strong></td><td>${x.name ? esc(x.name) : '<span class="none">尚未填寫名稱</span>'}</td>
      <td>${n ? `<button class="link" data-act="project-parts" data-id="${id}">${n} 項</button>` : '0 項'}</td>
      <td><div class="acts"><button data-act="project-edit" data-id="${id}">編輯</button><button class="danger" data-act="project-delete" data-id="${id}">刪除</button></div></td></tr>`;
  }).join('')}</tbody></table>` : '<div class="empty"><p>找不到符合的專案</p></div>';
}
function projectForm(code) {
  const x = db.projects.find(y => y.code === code);
  backTo = null;
  panel(`${top_(x ? '編輯專案' : '新增專案')}<form>${field('code', '專案編號', x?.code, 'placeholder="例如 PRJ-2615"')}${field('name', '專案名稱', x?.name)}
    ${x ? '<p class="demo">修改編號時，歸屬這個專案的零件會一起更新。</p>' : ''}${buttons(x ? '儲存' : '新增專案')}</form>`);
  formSubmit = d => {
    const next = d.code.toUpperCase();
    if (next === NONE) return wrong(`「${NONE}」是保留字，不能當作專案編號。`, 'f-code');
    if (db.projects.some(y => y.code.toUpperCase() === next && y.code !== code)) return wrong(`專案編號 ${next} 已經存在。`, 'f-code');
    change(x ? '已儲存專案' : `已新增專案 ${next}`, () => {
      const now = db.projects.find(y => y.code === code);
      if (!now) return db.projects.push({ code: next, name: d.name });
      Object.assign(now, { code: next, name: d.name });
      for (const p of db.parts) if (p.project === code) p.project = next;
      if (ui.project === code) ui.project = next;
    });
    closePanel();
  };
}
/* ---------- 部門 ---------- */
function renderDepts() {
  const list = [...db.depts].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
  $('dept-rows').innerHTML = list.length ? `<table><thead><tr><th>部門名稱</th><th>零件</th><th></th></tr></thead><tbody>${list.map(name => {
    const n = db.parts.filter(p => p.dept === name).length, id = esc(name);
    return `<tr><td><strong>${id}</strong></td><td>${n ? `<button class="link" data-act="dept-parts" data-id="${id}">${n} 項</button>` : '0 項'}</td>
      <td><div class="acts"><button data-act="dept-edit" data-id="${id}">編輯</button><button class="danger" data-act="dept-delete" data-id="${id}">刪除</button></div></td></tr>`;
  }).join('')}</tbody></table>` : '<div class="empty"><p>還沒有部門</p></div>';
}
function deptForm(old) {
  backTo = null;
  panel(`${top_(old ? '編輯部門' : '新增部門')}<form>${field('name', '部門名稱', old)}
    ${old ? '<p class="demo">修改名稱時，歸屬這個部門的零件會一起更新。</p>' : ''}${buttons(old ? '儲存' : '新增部門')}</form>`);
  formSubmit = d => {
    if (d.name === NONE) return wrong(`「${NONE}」是保留字，不能當作部門名稱。`, 'f-name');
    if (db.depts.some(x => sameText(x, d.name) && x !== old)) return wrong(`部門「${d.name}」已經存在。`, 'f-name');
    change(old ? '已儲存部門' : `已新增部門「${d.name}」`, () => {
      const at = db.depts.indexOf(old);
      if (at < 0) return db.depts.push(d.name);
      db.depts[at] = d.name;
      for (const p of db.parts) if (p.dept === old) p.dept = d.name;
      if (ui.dept === old) ui.dept = d.name;
    });
    closePanel();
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
function adminForm(account) {
  const old = account && adminOf(account), pass = 'type="password"';
  const secret = (name, label) => old ? field(name, label, '', pass, 'half').replace(' required', '') : field(name, label, '', pass, 'half');
  backTo = null;
  panel(`${top_(old ? '編輯管理員' : '新增管理員')}<form>${field('name', '姓名', old?.name)}
    ${old ? `<dl><dt>帳號</dt><dd>${esc(old.account)}</dd></dl>` : field('account', '帳號 <small>英文、數字或 . _ -，建立後不能修改</small>')}
    ${secret('password', old ? '新密碼 <small>不改就留空</small>' : '密碼 <small>至少 4 個字</small>')}${secret('again', '再輸入一次密碼')}
    <p class="demo">目前是測試版，密碼沒有加密，請不要使用真正的密碼。</p>${buttons(old ? '儲存' : '新增管理員')}</form>`);
  formSubmit = d => {
    if (!old && !/^[\w.-]+$/.test(d.account)) return wrong('帳號只能使用英文、數字或 . _ -。', 'f-account');
    if (!old && adminOf(d.account)) return wrong(`帳號 ${d.account} 已經存在。`, 'f-account');
    if ((!old || d.password) && d.password.length < 4) return wrong('密碼至少要 4 個字。', 'f-password');
    if (d.password !== d.again) return wrong('兩次輸入的密碼不一樣。', 'f-again');
    if (old && !adminOf(account)) return wrong('這個帳號已在其他視窗刪除，請關閉後重新查看。');
    change(old ? `已儲存管理員「${d.name}」` : `已新增管理員「${d.name}」`, () => {
      if (!old) return db.admins.push({ account: d.account, name: d.name, password: d.password });
      Object.assign(adminOf(account), { name: d.name }, d.password && { password: d.password });
    });
    closePanel();
  };
}

const PAGES = { find: renderFind, back: renderBack, manage: renderManage, projects: renderProjects, depts: renderDepts, admins: renderAdmins };
function render() {
  let page = location.hash.slice(1);
  if (!Object.hasOwn(PAGES, page)) page = 'find';
  if (admin && page === 'back') { // 管理員在管理頁直接歸還
    history.replaceState(null, '', '#manage');
    page = 'manage';
  }
  if (!admin && page !== 'find' && page !== 'back') {
    history.replaceState(null, '', '#find');
    loginForm(page);
    page = 'find';
  }
  document.querySelectorAll('[data-admin]').forEach(b => { b.hidden = !admin; });
  $('login-btn').hidden = $('guide').hidden = $('nav-back').hidden = admin;
  $('nav-manage').hidden = $('nav-projects').hidden = $('nav-depts').hidden = $('nav-admins').hidden = !admin;
  $('me').textContent = admin ? adminOf(me).name : '';
  $('nav-find').textContent = admin ? '找零件' : '登記借用';
  for (const p of Object.keys(PAGES)) {
    $('page-' + p).hidden = p !== page;
    page === p ? $('nav-' + p).setAttribute('aria-current', 'page') : $('nav-' + p).removeAttribute('aria-current');
  }
  const late = countSlips(db.loans.filter(isLate)), wait = countSlips(db.loans.filter(l => l.pending)), back = countSlips(db.loans.filter(l => l.back));
  $('guide').innerHTML = nextBorrow ? `正在繼續 <strong>${esc(nextBorrow.borrower)}</strong> 的登記，同一天借出的會合併成一張單。<button data-act="fresh">換人登記</button>` : '選擇要借的零件，填寫借用登記表，再找倉儲管理員領取。';
  $('back-count').textContent = back ? `待確認歸還 ${back}` : '';
  $('wait-count').textContent = wait ? `待交付 ${wait}` : '';
  $('late-count').textContent = late ? `逾期 ${late}` : '';
  PAGES[page]();
}

/* ---------- 側邊面板 ---------- */
function panel(html) {
  $('dlg-body').innerHTML = html;
  if (!$('dlg').open) $('dlg').showModal();
  $('dlg').scrollTop = 0;
}
function closePanel() {
  const id = backTo;
  backTo = formSubmit = null;
  if (id && part(id)) detail(id); else $('dlg').close();
}
const top_ = title => `<div class="top"><h2>${title}</h2><button type="button" data-act="close">關閉</button></div>`;

const codeLine = l => l.codes?.length ? `<br>產品編號：${esc(l.codes.join('、'))}` : '';
function detail(id) {
  const p = part(id);
  backTo = formSubmit = null;
  const now = openLoans(id).filter(l => !l.pending), waits = openLoans(id).filter(l => l.pending), old = db.loans.filter(l => l.partId === id && l.ret).reverse();
  panel(`${top_(esc(p.name))}
    <dl><dt>可借數量</dt><dd><strong>${free(p)}</strong>／總數 ${total(p)}</dd>
    ${p.project ? `<dt>專案編號</dt><dd>${esc(projectText(p.project))}</dd>` : ''}${p.dept ? `<dt>歸屬部門</dt><dd>${esc(p.dept)}</dd>` : ''}<dt>零件編號</dt><dd>${p.id}</dd>${p.acc.length ? `<dt>配件</dt><dd>${p.acc.map(a => `${esc(a.name)}：在庫 ${a.qty} 個${accOut(id, a.name) ? `，借出或待交付 ${accOut(id, a.name)} 個` : ''}`).join('<br>')}</dd>` : ''}</dl>
    <div class="acts"><button class="main" data-act="borrow" data-id="${id}" ${free(p) ? '' : 'disabled'}>${free(p) ? '借出' : '已全數借出'}</button>
    <button data-act="edit" data-id="${id}">編輯資料</button><button class="danger" data-act="delete" data-id="${id}">刪除</button></div>
    <div><h3>所在位置</h3>${p.places.map(x => `<div class="spot"><div class="top"><strong>${esc(x.place)}</strong><span>在庫 ${x.qty} 個</span></div>${p.coded && x.qty ? `<small>產品編號：${esc(x.codes.join('、'))}</small>` : ''}
      <div class="pics">${x.photos.map((_, i) => thumb(`${id}|${x.place}`, x.place, i)).join('') || '<span class="none">沒有照片</span>'}</div></div>`).join('')}</div>
    ${waits.length ? `<div><h3>待交付</h3>${waits.map(l => `<div class="loan"><div><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> 登記借用 ${amount(l)} ${badge(loanStatus(l))}
      <br><small>${day(l.start)} 至 ${day(l.due)}・取自 ${esc(l.from)}${codeLine(l)}${accLine(l)}</small></div><div class="acts"><button class="main" data-act="deliver" data-id="${l.id}">確認交付</button><button data-act="cancel" data-id="${l.id}">退回登記</button></div></div>`).join('')}</div>` : ''}
    <div><h3>目前借出</h3>${now.map(l => `<div class="loan"><div><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> 借走 ${amount(l)} ${badge(loanStatus(l))}
      <br><small>${day(l.start)} 至 ${day(l.due)}・${esc(withUnit(l.lender, l.lenderUnit))} 交付・取自 ${esc(l.from)}${codeLine(l)}${accLine(l)}${l.back ? `<br>已登記歸還 ${esc(backText(l.back))}，等待確認` : ''}</small></div><div class="acts">${l.back ? `<button class="main" data-act="return" data-id="${l.id}">確認歸還</button><button data-act="unback" data-id="${l.id}">退回歸還登記</button>` : `<button data-act="return" data-id="${l.id}">歸還</button><button data-act="cancel" data-id="${l.id}">取消登記</button>`}</div></div>`).join('') || '<p class="none">沒有借出中的紀錄</p>'}</div>
    <div><h3>歸還紀錄</h3>${old.map(l => `<div class="loan"><div class="place">${thumb(l.id, l.ret.place)}<div><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong> 歸還 ${l.qty ? `${l.qty} 個` : '配件'}，${esc(l.ret.receiver)} 接收
      <br><small>${day(l.ret.date)}・放在 ${esc(l.ret.place)}${codeLine(l)}${accLine(l)}</small></div></div></div>`).join('') || '<p class="none">還沒有歸還紀錄</p>'}</div>`);
}

/* ---------- 表單 ---------- */
const field = (name, label, value = '', attrs = '', cls = '') =>
  `<label class="${cls}"><span>${label}</span><input id="f-${name}" name="${name}" value="${esc(value)}" required autocomplete="off" ${attrs}></label>`;
// 交付者一律自己打字，不提供建議名單
const lenderFields = l => field('lender', '交付者', l?.lender, '', 'half') + field('lenderUnit', '交付者所屬單位', l?.lenderUnit, '', 'half');
const withUnit = (name, unit) => name + (unit ? `（${unit}）` : ''); // 舊紀錄沒有單位
// 下拉選單；選「其他」時才出現必填的空白欄位
const pickField = (key, label, value, list, extras) => `<div class="half choose">
  <label><span>${label}</span><select id="f-${key}" name="${key}" required data-pick><option value="">請選擇</option><option ${value === NONE ? 'selected' : ''}>${NONE}</option>
  ${list.map(([v, text]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(text)}</option>`).join('')}<option value="${OTHER}">其他（自行輸入）</option></select></label>
  ${extras.map(([name, text]) => `<label hidden><span>${text}</span><input id="f-${name}" name="${name}" required disabled autocomplete="off"></label>`).join('')}</div>`;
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
const places = () => options('places', [...new Set(db.parts.flatMap(p => p.places.map(x => x.place)))].sort());
const buttons = text => `<p class="err" id="err" role="alert"></p><div class="acts"><button class="main">${text}</button><button type="button" data-act="close">取消</button></div>`;
// 勾選產品編號，數量等於勾選的個數；on 是預先勾選的編號
const codeBox = (codes, on) => `<div class="codes">${codes.map((c, i) => `<label><input type="checkbox" name="code" id="f-code-${i}" value="${esc(c)}" ${on?.includes(c) ? 'checked' : ''}>${esc(c)}</label>`).join('')}</div>`;
const codePick = (title, codes, on) => `<div><strong>${title}</strong> <small>已選 <span id="code-n">${on ? on.length : 0}</span> 個</small><div id="code-list">${codeBox(codes, on)}</div></div>`;
const pickedCodes = () => [...$('dlg-body').querySelectorAll('[name=code]:checked')].map(x => x.value);
const splitCodes = text => text.split(/[\n,，、;；]+/).map(x => x.trim()).filter(Boolean);
const summary = p => `<div class="sum"><div><strong>${esc(p.name)}</strong><br><small>${esc(owner(p))}</small></div></div>`;
const wrong = (text, id) => { $('err').textContent = text; if (id) $(id)?.focus(); };

// 多張照片欄位，i 是 formPlaces 的索引
function drawPhotos(i) {
  $('photos-' + i).innerHTML = `<div class="pics">${formPlaces[i].photos.map((p, n) => `<div class="shot"><img src="${esc(src(p))}" alt="第 ${n + 1} 張照片"><button type="button" data-act="unphoto" data-i="${i}" data-n="${n}">移除</button></div>`).join('')}</div>
    <div class="acts"><label class="upload">${formPlaces[i].photos.length ? '再加照片' : '拍照或選擇照片'}<input type="file" id="f-photo-${i}" data-i="${i}" accept="image/*" multiple></label>
    <button type="button" data-act="fake" data-i="${i}">加入示意照片（測試用）</button></div>`;
}
async function readPhotos(i, files) {
  const set = formPlaces[i];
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
      set.photos.push(c.toDataURL('image/jpeg', .7));
    } catch { bad++; }
    URL.revokeObjectURL(url);
  }
  const at = formPlaces.indexOf(set); // 讀取期間表單可能已關閉，或位置已移除
  if (at < 0) return;
  drawPhotos(at);
  wrong(bad ? `有 ${bad} 張照片無法讀取，請改用 JPG 或 PNG。` : '');
}

function drawPlaces() {
  $('spots').innerHTML = formPlaces.map((x, i) => `<fieldset><legend>位置 ${i + 1}</legend>
    ${field('place-' + i, '位置名稱', x.place, `list="places" data-i="${i}" data-k="place" placeholder="例如 A 區 01 架 2 層"`, formCoded ? '' : 'half')}
    ${formCoded ? `<label><span>在庫的產品編號 <small>一行一個，共 <span id="codes-n-${i}">${splitCodes(x.text).length}</span> 個</small></span><textarea id="f-codes-${i}" rows="4" data-i="${i}" data-k="text" placeholder="例如&#10;SM400-001&#10;SM400-002">${esc(x.text)}</textarea></label>`
      : field('qty-' + i, '在庫數量', x.qty, `type="number" min="0" step="1" data-i="${i}" data-k="qty"`, 'half')}
    <div class="photos" id="photos-${i}"></div>
    ${formPlaces.length > 1 ? `<div><button type="button" class="danger" data-act="unplace" data-i="${i}">移除這個位置</button></div>` : ''}</fieldset>`).join('');
  formPlaces.forEach((_, i) => drawPhotos(i));
}
function drawAcc() {
  $('accs').innerHTML = formAcc.map((a, i) => `<fieldset><legend>配件 ${i + 1}</legend>
    ${field('acc-name-' + i, '配件名稱', a.name, `data-i="${i}" data-a="name" placeholder="例如 電源線" ${a.out ? 'readonly' : ''}`, 'half')}${field('acc-qty-' + i, '在庫數量', a.qty, `type="number" min="0" step="1" data-i="${i}" data-a="qty"`, 'half')}
    ${a.out ? `<small>另有 ${a.out} 個借出中或待交付，歸還前不能改名或移除。</small>` : `<div><button type="button" class="danger" data-act="unacc" data-i="${i}">移除這個配件</button></div>`}</fieldset>`).join('');
}
function partForm(id) {
  const p = id ? part(id) : null, out = p ? lent(id) + held(id) : 0;
  backTo = id || null;
  // old 記住原本的位置名稱，改名時才能同步借出中的紀錄
  formPlaces = p ? p.places.map(x => ({ ...x, photos: [...x.photos], old: x.place, text: (x.codes || []).join('\n') })) : [{ place: '', qty: 1, photos: [], text: '' }];
  formCoded = !!p?.coded;
  formAcc = (p?.acc || []).map(a => ({ ...a, out: accOut(id, a.name) }));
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
    const project = d.project === NONE ? '' : d.project === OTHER ? d['project-new'].toUpperCase() : d.project;
    const same = d.project === OTHER && db.projects.find(x => sameText(x.code, project));
    if (same) return wrong(`專案「${projectText(same.code)}」已經存在，請直接從選單選擇。`, 'f-project-new');
    // 輸入的部門若已在清單裡，就沿用原本那一筆
    const dept = d.dept === NONE ? '' : d.dept === OTHER ? db.depts.find(x => sameText(x, d['dept-new'])) || d['dept-new'] : d.dept;
    if (!project && !dept) return wrong(`專案編號和歸屬部門不能同時選「${NONE}」。`, 'f-project');
    const list = formPlaces.map(x => {
      const codes = formCoded ? splitCodes(x.text) : [];
      return { ...x, place: x.place.trim(), codes, qty: formCoded ? codes.length : +x.qty };
    });
    const seen = new Set(p ? openLoans(id).flatMap(l => l.codes || []).map(c => c.toUpperCase()) : []);
    for (const [i, x] of list.entries()) for (const c of x.codes) {
      if (seen.has(c.toUpperCase())) return wrong(`產品編號「${c}」重複了，或已在借出中、待交付。`, 'f-codes-' + i);
      seen.add(c.toUpperCase());
    }
    const twice = list.findIndex((x, i) => list.findIndex(y => y.place === x.place) < i);
    if (twice >= 0) return wrong(`「${list[twice].place}」重複了，請合併成同一個位置。`, 'f-place-' + twice);
    const bare = list.findIndex(x => !x.old && !x.photos.length);
    if (bare >= 0) return wrong(`請為位置 ${bare + 1} 附上至少一張照片。`, 'f-photo-' + bare);
    if (!list.some(x => x.qty) && !out) return wrong(formCoded ? '請至少輸入 1 個產品編號。' : '總數量至少要有 1 個。', formCoded ? 'f-codes-0' : 'f-qty-0');
    const acc = formAcc.map(a => ({ name: a.name.trim(), qty: +a.qty }));
    const again = acc.findIndex((a, i) => acc.findIndex(b => sameText(a.name, b.name)) < i);
    if (again >= 0) return wrong(`配件「${acc[again].name}」重複了，請合併成一筆。`, 'f-acc-name-' + again);
    const data = { name: d.name, project, dept, acc, coded: formCoded, places: list.map(({ old, text, ...x }) => x) };
    const made = [project && !projectExists(project) && `專案 ${project}`, dept && !db.depts.includes(dept) && `部門「${dept}」`].filter(Boolean);
    change((p ? '已儲存零件資料' : `已新增「${d.name}」`) + (made.length ? `，並建立${made.join('、')}` : ''), () => {
      if (project && !projectExists(project)) db.projects.push({ code: project, name: d['project-name'] });
      if (dept && !db.depts.includes(dept)) db.depts.push(dept);
      if (!p) return db.parts.unshift({ id: backTo = nextId(db.parts, 'P-'), ...data });
      Object.assign(part(id), data);
      for (const l of openLoans(id)) l.from = list.find(x => x.old === l.from)?.place || l.from;
    });
    closePanel();
  };
}

// 借用時勾選要一起借的配件
const accPick = p => !p.acc.length ? '' : `<div class="places"><strong>配件 <small>選填，要一起借的才勾選</small></strong>${p.acc.map((a, i) => `<div class="acc"><label class="check"><input type="checkbox" id="f-acc-${i}" data-acc="${i}" value="${esc(a.name)}" ${a.qty ? '' : 'disabled'}><span>${esc(a.name)} <small>${a.qty ? `可借 ${a.qty} 個` : '已全數借出'}</small></span></label>
  <input type="number" id="f-accq-${i}" min="1" max="${a.qty}" step="1" value="1" required disabled aria-label="${esc(a.name)}的數量"></div>`).join('')}</div>`;
const pickedAcc = () => [...$('dlg-body').querySelectorAll('[data-acc]:checked')].map(x => ({ name: x.value, qty: +$('f-accq-' + x.dataset.acc).value }));
function borrowForm(id, fromDetail) {
  const pre = !admin && nextBorrow || {}, p = part(id), first = p.places.find(x => x.qty);
  if (!first) return toast('這個零件已全數借出');
  backTo = fromDetail ? id : null;
  panel(`${top_(admin ? '借出零件' : '借用登記表')}${summary(p)}<form>
    <div class="places" role="radiogroup" aria-label="從哪個位置拿"><strong>從哪個位置拿</strong>${p.places.map((x, i) => `<label class="pick"><input type="radio" name="from" value="${esc(x.place)}" data-id="${id}" data-max="${x.qty}" id="f-from-${i}" ${x === first ? 'checked' : ''} ${x.qty ? '' : 'disabled'}>
      ${thumb(`${id}|${x.place}`, x.place)}<span>${esc(x.place)}<br><small>可借 ${x.qty} 個</small></span></label>`).join('')}</div>
    ${p.coded ? codePick('選擇借出的產品編號', first.codes) : field('qty', '借用數量', 1, `type="number" min="1" max="${first.qty}" step="1"`)}
    ${accPick(p)}
    ${field('borrower', '借出者', pre.borrower, 'list="people"', 'half')}${field('borrowerUnit', '借出者所屬單位', pre.borrowerUnit, '', 'half')}
    ${lenderFields(pre)}
    ${field('start', '借出日期', isoDay(), `type="date" max="${isoDay()}" ${admin ? '' : 'readonly'}`, 'half')}${field('due', '預計歸還日期', pre.due || isoDay(7), 'type="date"', 'half')}
    ${buttons(admin ? '確認借出' : '送出登記')}${people()}</form>`);
  formSubmit = d => {
    const now = part(id), x = now && spot(now, d.from), codes = p.coded ? pickedCodes() : [], n = p.coded ? codes.length : +d.qty, acc = pickedAcc();
    if (!admin) d.start = isoDay(); // 借用的人登記時，借出日期就是登記當天
    if (!n) return wrong('請至少選擇 1 個產品編號。', 'f-code-0');
    const short = acc.find(a => !(now?.acc.find(x => x.name === a.name)?.qty >= a.qty));
    if (short) return wrong(`配件「${short.name}」的庫存已變動，請關閉後重新選擇。`);
    if (!x || x.qty < n || !!now.coded !== !!p.coded || codes.some(c => !x.codes.includes(c))) return wrong(`庫存已變動，「${d.from}」目前剩 ${x ? x.qty : 0} 個，請關閉後重新選擇。`);
    if (d.due < d.start) return wrong('預計歸還日期不能早於借出日期。', 'f-due');
    change(`${d.borrower} 借走 ${n} 個「${now.name}」`, () => { // 管理員自己登記就是當場交付，不用再確認
      x.qty -= n;
      moveAcc(now, acc, -1);
      if (p.coded) x.codes = x.codes.filter(c => !codes.includes(c));
      db.loans.push({ id: nextId(db.loans, 'L-'), partId: id, from: d.from, qty: n, codes, acc, borrower: d.borrower, borrowerUnit: d.borrowerUnit, lender: d.lender, lenderUnit: d.lenderUnit, start: d.start, due: d.due, ret: null, pending: !admin });
    }, admin);
    if (admin) return closePanel();
    $('toast').hidden = true;
    formSubmit = null;
    lastSent = { borrower: d.borrower, borrowerUnit: d.borrowerUnit, lender: d.lender, lenderUnit: d.lenderUnit, due: d.due };
    const slip = sameSlip(db.loans.at(-1));
    panel(`${top_('登記已送出')}<dl><dt>零件</dt><dd><strong>${esc(now.name)}</strong>，${n} 個</dd>${codes.length ? `<dt>產品編號</dt><dd>${esc(codes.join('、'))}</dd>` : ''}${acc.length ? `<dt>配件</dt><dd>${esc(accText(acc))}</dd>` : ''}<dt>拿取位置</dt><dd>${esc(d.from)}</dd><dt>借出者</dt><dd>${esc(withUnit(d.borrower, d.borrowerUnit))}</dd><dt>交付者</dt><dd>${esc(withUnit(d.lender, d.lenderUnit))}</dd>
      <dt>借出日期範圍</dt><dd>${day(d.start)} 至 ${day(d.due)}</dd></dl><p class="demo"><strong>還沒完成借出。</strong>零件已先為你保留，請找倉儲管理員領取，管理員確認交付後才算借出。</p>${slip.length > 1 ? `<div><strong>同一天的借用單，共 ${slip.length} 項</strong><br>${slip.map(l => esc(part(l.partId).name)).join('、')}</div>` : ''}<p>內容有誤也請找倉儲管理員處理。</p><div class="acts"><button class="main" data-act="again">再登記其他零件</button><button data-act="close">完成</button></div>`);
  };
}

function deliverForm(loanId, fromDetail) {
  const l = db.loans.find(x => x.id === loanId), p = part(l.partId);
  backTo = fromDetail ? p.id : null;
  panel(`${top_('確認交付')}${summary(p)}
    <dl><dt>借出者</dt><dd><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong></dd><dt>數量</dt><dd>${l.qty} 個</dd>${l.codes?.length ? `<dt>產品編號</dt><dd><strong>${esc(l.codes.join('、'))}</strong></dd>` : ''}${accText(l.acc) ? `<dt>配件</dt><dd><strong>${esc(accText(l.acc))}</strong></dd>` : ''}
    <dt>拿取位置</dt><dd><div class="place">${thumb(`${p.id}|${l.from}`, l.from)}<span>${esc(l.from)}</span></div></dd><dt>借出日期</dt><dd>${day(l.start)}（登記日）</dd></dl>
    <form>${lenderFields(l)}
    ${field('due', '預計歸還日期', l.due < isoDay() ? isoDay() : l.due, 'type="date"')}
    <p class="err" id="err" role="alert"></p><div class="acts"><button class="main">確認已交付</button><button type="button" class="danger" data-act="cancel" data-id="${l.id}">退回登記</button><button type="button" data-act="close">取消</button></div>${people()}</form>`);
  formSubmit = d => {
    const loan = db.loans.find(x => x.id === loanId);
    if (!loan?.pending) return wrong('這筆登記已在其他視窗處理，請關閉後重新查看。');
    if (d.due < loan.start) return wrong('預計歸還日期不能早於借出日期。', 'f-due');
    change(`已交付 ${loan.qty} 個「${p.name}」給 ${loan.borrower}`, () => Object.assign(loan, { lender: d.lender, lenderUnit: d.lenderUnit, due: d.due, pending: false }));
    closePanel();
  };
}

// 同一張單的待交付一次確認；各項保留自己的預計歸還日期
function deliverAllForm(loanId) {
  const find = () => { const l = db.loans.find(x => x.id === loanId); return l ? sameSlip(l).filter(x => x.pending) : []; };
  const list = find(), l = list[0], ids = list.map(x => x.id).join();
  backTo = null;
  panel(`${top_('全部確認交付')}<dl><dt>借出者</dt><dd><strong>${esc(withUnit(l.borrower, l.borrowerUnit))}</strong></dd><dt>借出日期</dt><dd>${day(l.start)}（登記日）</dd></dl>
    <div>${list.map(x => `<div class="loan"><div><strong>${esc(part(x.partId).name)}</strong> ${amount(x)}<br><small>取自 ${esc(x.from)}・預計 ${day(x.due)} 歸還${codeLine(x)}${accLine(x)}</small></div></div>`).join('')}</div>
    <form>${lenderFields(l)}${buttons(`確認已交付 ${list.length} 項`)}</form>`);
  formSubmit = d => {
    const now = find();
    if (now.map(x => x.id).join() !== ids) return wrong('這張單已在其他視窗更新，請關閉後重新查看。');
    if (now.some(x => x.due < isoDay())) return wrong('有零件的預計歸還日期已經過了，請改用單項的「確認交付」修改日期。');
    change(`已交付 ${now.length} 項給 ${l.borrower}`, () => now.forEach(x => Object.assign(x, { lender: d.lender, lenderUnit: d.lenderUnit, pending: false })));
    closePanel();
  };
}

// 借用的人只能登記歸還（存成 back，數量不變）；管理員確認或直接歸還時才更新數量
function returnForm(loanId, fromDetail) {
  const l = db.loans.find(x => x.id === loanId), p = part(l.partId);
  if (!admin && l.back) return toast('這筆已登記歸還，請找倉儲管理員確認');
  const lentAcc = (l.acc || []).filter(a => a.qty);
  const back = l.back, other = back && back.place !== l.from;
  backTo = fromDetail ? p.id : null;
  formPlaces = [{ photos: [...(back?.photos || [])] }];
  panel(`${top_(!admin ? '登記歸還' : back ? '確認歸還' : '歸還零件')}${summary(p)}
    ${back ? '<p class="demo">借用的人已登記歸還。請核對實物，內容不對可以直接修改，確認後數量才會更新。</p>' : ''}
    <dl><dt>借出者</dt><dd>${esc(withUnit(l.borrower, l.borrowerUnit))}</dd><dt>借出數量</dt><dd>${amount(l)}</dd>${accText(l.acc) ? `<dt>借出配件</dt><dd>${esc(accText(l.acc))}</dd>` : ''}<dt>交付者</dt><dd>${esc(withUnit(l.lender, l.lenderUnit))}</dd><dt>拿取位置</dt><dd>${esc(l.from)}</dd><dt>借出日期範圍</dt><dd>${day(l.start)} 至 ${day(l.due)} ${badge(loanStatus(l))}</dd></dl>
    <form>${!l.qty ? '' : p.coded ? codePick('歸還的產品編號', l.codes, back ? back.codes : l.codes) : field('qty', `歸還數量 ${l.qty > 1 ? '<small>可分批歸還</small>' : ''}`, back ? back.qty : l.qty, `type="number" min="${lentAcc.length ? 0 : 1}" max="${l.qty}" step="1"`, 'half')}
    ${lentAcc.length ? `<div class="places"><strong>歸還的配件 <small>沒有一起還的填 0</small></strong>${lentAcc.map((a, i) => `<div class="acc"><label for="f-racc-${i}">${esc(a.name)} <small>借了 ${a.qty} 個</small></label><input type="number" id="f-racc-${i}" min="0" max="${a.qty}" step="1" value="${back ? back.acc?.find(b => b.name === a.name)?.qty || 0 : a.qty}" required></div>`).join('')}</div>` : ''}
    ${field('date', '歸還日期', back ? back.date : isoDay(), `type="date" min="${l.start}" max="${isoDay()}"`, p.coded || !l.qty || lentAcc.length ? '' : 'half')}
    ${admin ? field('receiver', '歸還接收人', back?.receiver || '', 'list="people"') : field('receiver', '歸還接收人 <small>選填，也可以由管理員確認時填</small>').replace(' required', '')}
    <div class="places" role="radiogroup" aria-label="歸還地點"><strong>歸還地點</strong>
      <label class="pick"><input type="radio" name="back" value="same" id="f-back-same" ${other ? '' : 'checked'}>${thumb(`${p.id}|${l.from}`, l.from)}<span>放回原處<br><small>${esc(l.from)}</small></span></label>
      <label class="pick"><input type="radio" name="back" value="other" id="f-back-other" ${other ? 'checked' : ''}><span>放到其他地點</span></label></div>
    <div id="other-place" ${other ? '' : 'hidden'}>${field('place', '其他地點', other ? back.place : '', `list="places" ${other ? '' : 'disabled'}`)}</div>
    <p class="demo" id="new-place" hidden>這是新的地點，會加到這個零件的所在位置。</p>
    <div><strong>歸還地點照片</strong> <small>選填，可多張</small><div class="photos" id="photos-0" style="margin-top:6px"></div></div>${buttons(admin ? '確認歸還' : '送出歸還登記')}${back ? `<button type="button" class="danger" data-act="unback" data-id="${l.id}">退回歸還登記</button>` : ''}${people()}${places()}</form>`);
  drawPhotos(0);
  const hint = () => { $('new-place').hidden = !$('f-place').value.trim() || !!spot(p, $('f-place').value.trim()); };
  $('f-place').oninput = hint;
  if (other) hint();
  $('f-back-same').onchange = $('f-back-other').onchange = () => {
    const other = $('f-back-other').checked;
    $('other-place').hidden = $('f-place').disabled = !other;
    if (other) { hint(); $('f-place').focus(); } else $('new-place').hidden = true;
  };
  formSubmit = d => {
    const loan = db.loans.find(x => x.id === loanId), codes = p.coded ? pickedCodes() : [], n = p.coded ? codes.length : +d.qty || 0, photos = formPlaces[0].photos;
    const acc = lentAcc.map((a, i) => ({ name: a.name, qty: +$('f-racc-' + i).value })).filter(a => a.qty);
    const accLeft = (now => now.map(a => ({ name: a.name, qty: a.qty - (acc.find(b => b.name === a.name)?.qty || 0) })).filter(a => a.qty))(loan?.acc || []);
    const place = d.back === 'same' ? l.from : d.place;
    if (!n && !acc.length) return wrong(lentAcc.length ? '請至少歸還 1 個零件或配件。' : '請至少選擇 1 個要歸還的產品編號。', 'f-code-0');
    if (!loan || loan.ret || !loan.back !== !back || loan.qty < n || codes.some(c => !loan.codes.includes(c)) || accLeft.some(a => a.qty < 0) || acc.some(a => !loan.acc.some(b => b.name === a.name))) return wrong('這筆紀錄已在其他視窗更新，請關閉後重新操作。');
    if (!admin) {
      change('', () => { loan.back = { receiver: d.receiver, place, date: d.date, photos, qty: n, codes, acc }; }, false);
      $('toast').hidden = true;
      formSubmit = null;
      return panel(`${top_('歸還已登記')}<dl><dt>零件</dt><dd><strong>${esc(p.name)}</strong>${n ? `，${n} 個` : ''}</dd>${acc.length ? `<dt>配件</dt><dd>${esc(accText(acc))}</dd>` : ''}${accLeft.length ? `<dt>還沒還的配件</dt><dd>${esc(accText(accLeft))}</dd>` : ''}${codes.length ? `<dt>產品編號</dt><dd>${esc(codes.join('、'))}</dd>` : ''}<dt>借出者</dt><dd>${esc(withUnit(loan.borrower, loan.borrowerUnit))}</dd>${d.receiver ? `<dt>歸還接收人</dt><dd>${esc(d.receiver)}</dd>` : ''}<dt>歸還地點</dt><dd>${esc(place)}</dd><dt>歸還日期</dt><dd>${day(d.date)}</dd></dl>
        <p class="demo"><strong>還沒完成歸還。</strong>請把零件交給倉儲管理員，管理員確認後數量才會更新，在那之前仍算借出中。</p><div class="acts"><button class="main" data-act="close">完成</button></div>`);
    }
    const left = loan.qty - n;
    const rest = [left && `${left} 個`, accText(accLeft)].filter(Boolean).join('、');
    change(rest ? `已歸還 ${backText({ qty: n, acc })}，還有 ${rest}借出中` : `「${p.name}」已歸還`, () => {
      delete loan.back;
      const ret = { receiver: d.receiver, place, date: d.date, photos };
      if (rest) {
        loan.qty = left;
        loan.codes = (loan.codes || []).filter(c => !codes.includes(c));
        db.loans.push({ ...loan, id: nextId(db.loans, 'L-'), qty: n, codes, acc, ret });
        loan.acc = accLeft;
      } else loan.ret = ret;
      putBack(part(loan.partId), place, n, [...photos], codes);
      moveAcc(part(loan.partId), acc, 1);
    });
    closePanel();
  };
}

function loginForm(next = 'manage') {
  backTo = null;
  const demo = adminOf(DEMO_ADMIN.account)?.password === DEMO_ADMIN.password; // 改過密碼就不再提示
  panel(`${top_('管理員登入')}<form>${field('account', '帳號')}${field('password', '密碼', '', 'type="password"')}
    ${demo ? `<p class="demo">測試帳號 <strong>${DEMO_ADMIN.account}</strong>，密碼 <strong>${DEMO_ADMIN.password}</strong></p>` : ''}${buttons('登入')}</form>`);
  formSubmit = d => {
    const who = adminOf(d.account);
    if (!who || d.password !== who.password) return wrong('帳號或密碼不正確。', 'f-password');
    setAdmin(who.account);
    location.hash = next;
  };
}
function setAdmin(account) {
  me = account;
  nextBorrow = lastSent = null;
  admin = !!account;
  sessionStorage.setItem('warehouse-admin', account);
  undoData = null;
  $('toast').hidden = true;
  closePanel();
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
  toastTimer = setTimeout(() => { t.hidden = true; }, 7000);
}
const placeToast = () => ($('dlg').open ? $('dlg') : document.body).append($('toast'));

const actions = {
  // 再點一次已選的項目會取消選擇
  group: b => { const { key, v } = b.dataset; ui[key] = ui[key] === v ? '' : v; render(); },
  everything: () => { ui.project = ui.dept = $('project-q').value = ''; render(); },
  tab: b => { ui.tab = b.dataset.v; render(); },
  clear: () => { ui.tab = 'all'; for (const i of ['man-q', 'man-project', 'man-dept']) $(i).value = ''; render(); },
  detail: b => detail(b.dataset.id),
  add: () => partForm(),
  edit: b => partForm(b.dataset.id),
  borrow: b => borrowForm(b.dataset.id, $('dlg').open),
  'deliver-all': b => deliverAllForm(b.dataset.id),
  again: () => { nextBorrow = lastSent; closePanel(); render(); },
  fresh: () => { nextBorrow = null; render(); },
  acc: () => { formAcc.push({ name: '', qty: 1, out: 0 }); drawAcc(); $('f-acc-name-' + (formAcc.length - 1)).focus(); },
  unacc: b => { formAcc.splice(+b.dataset.i, 1); drawAcc(); },
  deliver: b => deliverForm(b.dataset.id, $('dlg').open),
  return: b => returnForm(b.dataset.id, $('dlg').open),
  close: closePanel,
  'project-add': () => projectForm(),
  'project-edit': b => projectForm(b.dataset.id),
  'project-parts': b => { ui.project = b.dataset.id; ui.dept = ''; $('project-q').value = $('find-q').value = ''; location.hash = 'find'; },
  'project-delete': b => {
    const code = b.dataset.id, n = db.parts.filter(p => p.project === code).length;
    if (n) return toast(`${code} 還有 ${n} 項零件，請先把零件改到其他專案或「${NONE}」`);
    change(`已刪除專案 ${code}`, () => { db.projects = db.projects.filter(x => x.code !== code); });
  },
  'dept-add': () => deptForm(),
  'dept-edit': b => deptForm(b.dataset.id),
  'dept-parts': b => { ui.dept = b.dataset.id; ui.project = ''; $('project-q').value = $('find-q').value = ''; location.hash = 'find'; },
  'dept-delete': b => {
    const name = b.dataset.id, n = db.parts.filter(p => p.dept === name).length;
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
  logout: () => { history.replaceState(null, '', '#find'); setAdmin(''); }, // 先離開管理頁，才不會又跳出登入視窗
  place: () => { formPlaces.push({ place: '', qty: 1, photos: [], text: '' }); drawPlaces(); $('f-place-' + (formPlaces.length - 1)).focus(); },
  unplace: b => { formPlaces.splice(+b.dataset.i, 1); drawPlaces(); },
  unphoto: b => { formPlaces[+b.dataset.i].photos.splice(+b.dataset.n, 1); drawPhotos(+b.dataset.i); },
  fake: b => {
    const i = +b.dataset.i;
    formPlaces[i].photos.push({ kind: 'box', label: ($('f-place-' + i) || $('f-place')).value.trim() || '示意照片' });
    drawPhotos(i); wrong('');
  },
  cancel: b => {
    const l = db.loans.find(x => x.id === b.dataset.id);
    if (!l) return toast('這筆登記已在其他視窗處理');
    const open = $('dlg').open;
    change(`已${!l.pending ? '取消' : open ? '退回' : '刪除'} ${l.borrower} 的登記，數量放回 ${l.from}`, () => {
      putBack(part(l.partId), l.from, l.qty, [], l.codes);
      moveAcc(part(l.partId), l.acc, 1);
      db.loans = db.loans.filter(x => x !== l);
    });
    if (open) detail(l.partId);
  },
  // 退回後這筆仍是借出中，借用的人可以重新登記
  unback: b => {
    const l = db.loans.find(x => x.id === b.dataset.id);
    if (!l?.back) return toast('這筆登記已在其他視窗處理');
    change(`已退回 ${l.borrower} 的歸還登記，仍算借出中`, () => { delete l.back; });
    detail(l.partId);
  },
  delete: b => {
    const p = part(b.dataset.id);
    if (openLoans(p.id).length) return toast('還有借出中或待交付的數量，處理完才能刪除');
    $('dlg').close();
    change(`已刪除「${p.name}」與其借還紀錄`, () => {
      db.parts = db.parts.filter(x => x !== p);
      db.loans = db.loans.filter(l => l.partId !== p.id);
    });
  },
  reset: () => change('已還原範例資料', () => { db = { ...sampleData(), admins: db.admins }; }), // 管理員帳號保留
  undo: () => {
    if (!undoData) return;
    db = JSON.parse(undoData);
    undoData = null;
    save(); render();
    backTo = formSubmit = null;
    if ($('dlg').open) $('dlg').close();
    toast('已復原');
  },
  zoom: b => {
    gallery = { list: photosOf(b.dataset.ref), at: +b.dataset.at, text: b.dataset.text };
    showPhoto(0);
    $('zoom').showModal();
  },
  prev: () => showPhoto(-1),
  next: () => showPhoto(1),
  unzoom: () => $('zoom').close(),
};
// 沒登入時只允許這些操作。這只是介面上的限制，正式版必須由後台檢查權限。
const PUBLIC = ['group', 'everything', 'borrow', 'return', 'again', 'fresh', 'fake', 'unphoto', 'close', 'login', 'zoom', 'unzoom', 'prev', 'next'];
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (b) {
    if (b.closest('label')) e.preventDefault(); // 點照片放大時不要切換選項
    if (admin || PUBLIC.includes(b.dataset.act)) actions[b.dataset.act](b);
    return;
  }
  if (e.target === $('zoom')) $('zoom').close();
  if (e.target === $('dlg') && !formSubmit) $('dlg').close(); // 填表中點背景不關閉，避免誤觸遺失內容
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const d = Object.fromEntries([...new FormData(e.target)].map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
  const blank = [...e.target.querySelectorAll('input[required]:enabled, select[required]')].find(i => !i.value.trim());
  if (blank) return wrong('請填寫所有欄位。', blank.id);
  formSubmit(d);
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.type === 'file' && t.files[0]) readPhotos(+t.dataset.i, [...t.files]);
  if ('pick' in t.dataset) {
    syncPicks();
    if (t.value === OTHER) $(t.id + '-new').focus();
  }
  if (t.name === 'from') {
    const p = part(t.dataset.id);
    if (p.coded) { $('code-list').innerHTML = codeBox(spot(p, t.value).codes); $('code-n').textContent = 0; }
    else $('f-qty').max = t.dataset.max;
  }
  if (t.name === 'code' && t.type === 'checkbox') $('code-n').textContent = pickedCodes().length;
  if ('acc' in t.dataset) $('f-accq-' + t.dataset.acc).disabled = !t.checked;
  if (t.id === 'f-coded') { formCoded = t.checked; drawPlaces(); }
});
document.addEventListener('input', e => {
  if (e.target.dataset.a) formAcc[+e.target.dataset.i][e.target.dataset.a] = e.target.value;
  if (e.target.dataset.k) formPlaces[+e.target.dataset.i][e.target.dataset.k] = e.target.value;
  if (e.target.dataset.k === 'text') $('codes-n-' + e.target.dataset.i).textContent = splitCodes(e.target.value).length;
});
$('zoom').addEventListener('keydown', e => {
  if (e.key === 'ArrowLeft') showPhoto(-1);
  if (e.key === 'ArrowRight') showPhoto(1);
});
// 同一台電腦開兩個分頁（管理員與借用者）時同步資料
addEventListener('storage', e => {
  if (e.key !== KEY) return;
  db = load();
  undoData = null;
  $('toast').hidden = true;
  if (admin && !adminOf(me)) return actions.logout(); // 帳號已在其他分頁刪除
  render();
});
$('dlg').addEventListener('cancel', e => { if (e.target === $('dlg') && formSubmit) { e.preventDefault(); closePanel(); } });
$('dlg').addEventListener('close', placeToast);
$('find-q').oninput = $('man-q').oninput = $('man-project').oninput = $('man-dept').onchange = render;
$('pro-q').oninput = $('back-q').oninput = render;
$('project-q').oninput = () => { ui.project = ''; render(); };
addEventListener('hashchange', () => { render(); scrollTo(0, 0); });
render();
