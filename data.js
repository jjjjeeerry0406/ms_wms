// 示範版（直接打開 index.html）使用的範例資料；從後台打開時，資料由後台提供，只用到這裡的日期與示意照片函式。
const isoDay = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
};

// 範例專案；實際使用的清單存在 db.projects，由管理員在「專案」頁維護
const SAMPLE_PROJECTS = {
  'PRJ-2601': '自動上下料機',
  'PRJ-2604': '視覺檢測站',
  'PRJ-2609': '輸送線改造',
  'PRJ-2612': '老化測試櫃',
};

const SAMPLE_UNITS = { 張家豪: '機構部', 黃雅婷: '測試部', 李冠廷: '電控部', 許哲瑋: '生產部', 吳佩珊: '電控部' };
// 配件：[名稱, 在庫數量]；借用時可以選擇要不要一起借
const SAMPLE_ACC = {
  '伺服馬達 400W': [['電源線 3 米', 4], ['編碼器線 3 米', 4]],
  '工業相機 500 萬畫素': [['USB3 傳輸線', 3], ['16mm 鏡頭', 2]],
  'PLC 主機模組': [['通訊線 RS485', 2]],
  '溫度控制器': [['K 型感溫線', 6]],
};
const sampleAcc = name => (SAMPLE_ACC[name] || []).map(([name, qty]) => ({ name, qty }));
const PEOPLE = ['陳怡君', '林志偉', '黃雅婷', '張家豪', '吳佩珊', '李冠廷', '王淑芬', '許哲瑋'];

// 示範版的測試帳號。後台的帳號密碼由 server.py 驗證，和這裡無關。
const DEMO_ADMIN = { account: 'admin', name: '預設管理員', password: '1234' };

const SAMPLE_DEPTS = ['機構部', '電控部', '測試部', '生產部'];

// 零件的 project（專案編號）或 dept（部門）是空字串，代表「不歸屬」
// 零件：places 是所有存放位置，每個位置有自己的在庫數量 qty 與多張照片 photos
// coded 為 true 代表每個實物都有產品編號：places[].codes 是在庫的編號，借用的 codes 是被借走的編號，數量等於編號數
// 借用：pending 為 true 代表申請中，數量先保留；管理員接受後有 plan（預計交付時間 time 與地點 place），確認交付後才算借出
// 被拒絕的申請移到 denied，記錄拒絕日期，不影響庫存
// 借用：lender 是交付者，交付時才有；是登入的管理員時 lenderAccount 記錄帳號
// 借用：from 是從哪個位置拿走；ret 為 null 代表還沒歸還
// 照片可以是 'img:編號'（上傳的照片，內容存在 IndexedDB）、data URL，或是 { kind, label } 示意圖
function sampleData() {
  const pic = (kind, label) => ({ kind, label });
  const parts = [
    ['P-0001', '深溝滾珠軸承 6204', 'PRJ-2601', '機構部', 'bearing', [['A 區 01 架 2 層', 28], ['D 區 02 架 3 層', 12]]],
    ['P-0002', '伺服馬達 400W', 'PRJ-2601', '電控部', 'motor', [['B 區 02 架 1 層', 3, ['SM400-003', 'SM400-004', 'SM400-005']], ['C 區 02 櫃 1 層', 1, ['SM400-006']]]],
    ['P-0003', '線性滑軌 HGR20', 'PRJ-2601', '機構部', 'rail', [['A 區 03 架 1 層', 12]]],
    ['P-0004', '工業相機 500 萬畫素', 'PRJ-2604', '測試部', 'camera', [['C 區 01 櫃 3 層', 3, ['CAM5M-002', 'CAM5M-003', 'CAM5M-004']]]],
    ['P-0005', '環形光源 白光', 'PRJ-2604', '測試部', 'bearing', [['C 區 01 櫃 2 層', 5]]],
    ['P-0006', 'PLC 主機模組', 'PRJ-2604', '電控部', 'board', [['B 區 01 架 3 層', 0, []]]],
    ['P-0007', '正時皮帶輪 5M', 'PRJ-2609', '機構部', 'gear', [['A 區 02 架 2 層', 14]]],
    ['P-0008', '光電感測器 NPN', '', '電控部', 'camera', [['B 區 03 架 2 層', 15], ['B 區 03 架 3 層', 10]]],
    ['P-0009', '減速馬達 1:30', 'PRJ-2609', '生產部', 'motor', [['D 區 01 架 1 層', 6], ['D 區 暫存區', 1]]],
    ['P-0010', '溫度控制器', 'PRJ-2612', '電控部', 'board', [['B 區 01 架 2 層', 8]]],
    ['P-0011', '傳動齒輪 M2 40T', 'PRJ-2612', '生產部', 'gear', [['D 區 02 架 2 層', 14]]],
    ['P-0012', '鋁擠型 4040 1 米', 'PRJ-2612', '', 'rail', [['D 區 03 架 1 層', 30]]],
  ].map(([id, name, project, dept, kind, places]) => ({
    id, name, project, dept, coded: !!places[0][2], acc: sampleAcc(name),
    places: places.map(([place, qty, codes = []]) => ({ place, qty, codes, photos: [pic(kind, place), pic('box', place)] })),
  }));

  const back = (receiver, place, day, photos) => ({ receiver, place, date: isoDay(day), photos });
  const loans = [
    ['P-0002', 'B 區 02 架 1 層', 2, '張家豪', '陳怡君', -12, -3, null, ['SM400-001', 'SM400-002']],
    ['P-0004', 'C 區 01 櫃 3 層', 1, '黃雅婷', '林志偉', -4, 6, null, ['CAM5M-001'], false, [{ name: 'USB3 傳輸線', qty: 1 }]],
    ['P-0006', 'B 區 01 架 3 層', 3, '黃雅婷', '林志偉', -4, 7, null, ['PLC-001', 'PLC-002', 'PLC-003']],
    ['P-0007', 'A 區 02 架 2 層', 4, '許哲瑋', '王淑芬', -20, -6, null],
    ['P-0010', 'B 區 01 架 2 層', 2, '吳佩珊', '林志偉', -2, 0, null],
    ['P-0001', 'A 區 01 架 2 層', 8, '張家豪', '陳怡君', -30, -16, back('王淑芬', 'A 區 01 架 2 層', -18, [])],
    ['P-0009', 'D 區 01 架 1 層', 1, '黃雅婷', '林志偉', -25, -15, back('陳怡君', 'D 區 暫存區', -13, [pic('motor', 'D 區 暫存區')])],
    ['P-0009', 'D 區 01 架 1 層', 1, '許哲瑋', '陳怡君', 0, 7, null, [], true],
  ].map(([partId, from, qty, borrower, lender, s, e, ret, codes = [], pending = false, acc = []], i) =>
    ({ id: 'L-' + String(i + 1).padStart(4, '0'), partId, from, qty, codes, acc, borrower, borrowerUnit: SAMPLE_UNITS[borrower], lender: pending ? '' : lender, lenderUnit: pending ? '' : '倉儲部', start: isoDay(s), due: isoDay(e), ret, pending }));
  const projects = Object.entries(SAMPLE_PROJECTS).map(([code, name]) => ({ code, name }));
  return { projects, depts: [...SAMPLE_DEPTS], admins: [{ ...DEMO_ADMIN }], parts, loans, denied: [] };
}

// 示意照片：料架上的零件與位置標籤
function samplePhoto({ kind, label }) {
  const teeth = Array.from({ length: 12 }, (_, i) => `<rect x="-9" y="-68" width="18" height="24" rx="3" transform="rotate(${i * 30})"/>`).join('');
  const item = {
    bearing: '<circle r="62" fill="#8d99a6"/><circle r="55" fill="#dfe5ea"/><circle r="43" fill="#76838f"/><circle r="31" fill="#dfe5ea"/><circle r="21" fill="#28323c"/>',
    gear: `<g fill="#75818c">${teeth}<circle r="54"/></g><circle r="42" fill="#c5cdd4"/><circle r="17" fill="#28323c"/>`,
    motor: '<rect x="-78" y="-46" width="112" height="100" rx="8" fill="#27313b"/><path d="M-60-46v100M-40-46v100M-20-46v100M0-46v100" stroke="#4d5a66" stroke-width="6"/><rect x="34" y="-54" width="20" height="116" fill="#aeb8c1"/><rect x="54" y="-9" width="42" height="22" fill="#dfe5ea"/>',
    rail: '<path d="M-130 38L90-12l40 14L-90 58z" fill="#dfe5ea"/><path d="M-90 58L130 2v14L-90 70z" fill="#84919d"/><path d="M-32-22l62-14 34 12v36L2 26l-34-12z" fill="#3b4753"/><path d="M-32-22l62-14 34 12L2-10z" fill="#667380"/>',
    camera: '<rect x="-62" y="-44" width="96" height="100" rx="8" fill="#303b46"/><rect x="34" y="-30" width="42" height="72" fill="#75818c"/><ellipse cx="78" cy="6" rx="13" ry="36" fill="#121a21"/><ellipse cx="80" cy="0" rx="5" ry="15" fill="#6d9bd1"/>',
    board: '<rect x="-84" y="-54" width="168" height="112" rx="6" fill="#d7dde2"/><rect x="-70" y="-40" width="78" height="50" fill="#22303c"/><path d="M-60-24h42M-60-8h28" stroke="#8fd0a5" stroke-width="6"/><path d="M-70 32H70" stroke="#4a5763" stroke-width="16" stroke-dasharray="12 6"/><circle cx="46" cy="-16" r="15" fill="#4a5763"/>',
    box: '<path d="M-74-34L0-54l74 20v80L0 66l-74-20z" fill="#c99a63"/><path d="M0-14l74-20v80L0 66z" fill="#a97b47"/><path d="M-74-34L0-54l74 20L0-14z" fill="#e2ba86"/>',
  }[kind];
  const safe = String(label || '').slice(0, 16).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 360" width="960" height="720">
<defs><linearGradient id="w" x2="0" y2="1"><stop stop-color="#aeb9c2"/><stop offset="1" stop-color="#dbe0e4"/></linearGradient></defs>
<rect width="480" height="360" fill="url(#w)"/>
<path d="M58 0h88v36H58zM166-10h120v46H166zM330 0h76v36h-76z" fill="#b58a59"/><path d="M58 0h30v36H58zM166 0h36v36h-36zM330 0h24v36h-24z" fill="#cda574"/>
<path d="M0 36h480v24H0z" fill="#e8641b"/><path d="M0 54h480v6H0z" fill="#ae4410"/>
<ellipse cx="240" cy="262" rx="130" ry="12" fill="#66727d" opacity=".45"/>
<g transform="translate(240 178) scale(1.25)">${item}</g>
<path d="M0 264h480v52H0z" fill="#e8641b"/><path d="M0 306h480v10H0z" fill="#ae4410"/>
<path d="M0 0h26v360H0zM454 0h26v360h-26z" fill="#1d4b94"/><path d="M20 0h6v360h-6zM454 0h6v360h-6z" fill="#12366f"/>
<rect x="120" y="270" width="240" height="34" rx="3" fill="#fff"/><text x="240" y="295" text-anchor="middle" font-family="Microsoft JhengHei,sans-serif" font-size="22" font-weight="700" fill="#17212b">${safe}</text></svg>`);
}
