// 在電腦上測試 Apps Script 的純邏輯（解析、寄件者驗證、分類）。執行：node tests/run.js
// 測試資料都是照真實信件「結構」做的假資料，不含真實消費紀錄。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ctx = vm.createContext({ console });
for (const f of ['Parser.gs', 'SenderCheck.gs', 'Classify.gs']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', f), 'utf8'), ctx, { filename: f });
}
const { parseCtbcHtml, verifyCtbcSender, classifyTxn, toFirebaseKey } = ctx;
const plain = (x) => JSON.parse(JSON.stringify(x)); // 跨 vm 的物件轉成一般物件再比較

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + e.message.split('\n').join('\n    ')); }
}

// ---------- 假信件 HTML（結構照真實信件：外框表格、標題列、<tdstyle= 黏在一起、<br> 換行） ----------
const td = (inner, glued) => (glued ? `<td\nstyle="padding: 5px;">`.replace('\n', '') + inner + '</td>' : `<td style="padding:5px">${inner}</td>`);
const row = (cells) => `<tr>${cells.map((c, i) => td(c, i < 2)).join('\n')}</tr>`;
const mail = (rows) => `<html><body><table><tr><td>
  <table><tr><td>消費成交回報</td></tr></table>
  <table><tbody>
    <tr><td>卡別</td><td>末四碼</td><td>消費日</td><td>消費金額</td><td>商店名稱</td><td>商店類型│交易類型</td></tr>
    ${rows.map(row).join('\n')}
  </tbody></table>
  </td></tr></table><p>註:商店名稱僅供參考</p></body></html>`;

console.log('Parser');
test('三列（同一天合併寄出）全部解析', () => {
  const r = parseCtbcHtml(mail([
    ['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/26<br>08:50', ' $95 元 ', '連支＊餐廳 ', '餐飲美食<br>非實體卡交易'],
    ['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/26<br>11:52', ' $140 元 ', '測試小吃店', '餐飲美食<br>行動支付'],
    ['中油聯名卡<br>(正卡)', '3638', '2026/11/26<br>19:05', ' $1,234 元 ', '測試加油站', '交通汽修/停車<br>實體卡交易'],
  ]));
  assert.deepStrictEqual(plain(r.errors), []);
  assert.strictEqual(r.rows.length, 3);
  assert.deepStrictEqual(plain(r.rows[0]), { cardName: 'LINE Pay信用卡(正卡)', last4: '0564', date: '2026-11-26T08:50', amount: 95, merchant: '連支＊餐廳', storeType: '餐飲美食', txnType: '非實體卡交易' });
  assert.strictEqual(r.rows[2].amount, 1234);
  assert.strictEqual(r.rows[2].last4, '3638');
  assert.strictEqual(r.rows[2].storeType, '交通汽修/停車');
});
test('類型格只有一行、而且是交易類型 → storeType 留空', () => {
  const r = parseCtbcHtml(mail([['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/01<br>12:00', '$60 元', '測試商店', '非實體卡交易']]));
  assert.strictEqual(r.rows[0].storeType, '');
  assert.strictEqual(r.rows[0].txnType, '非實體卡交易');
});
test('類型格只有一行、不是交易類型 → 當成商店類型', () => {
  const r = parseCtbcHtml(mail([['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/01<br>12:00', '$60 元', '測試商店', '餐飲美食']]));
  assert.strictEqual(r.rows[0].storeType, '餐飲美食');
  assert.strictEqual(r.rows[0].txnType, '');
});
test('退款：負號或「退」字都變負數', () => {
  const r = parseCtbcHtml(mail([
    ['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/02<br>10:00', '-$150 元', '測試藥妝', '量販超市/食品<br>實體卡交易'],
    ['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/02<br>10:01', '$80 元', '測試藥妝', '量販超市/食品<br>退貨'],
    ['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/02<br>10:02', '－$20 元', '測試藥妝', '量販超市/食品<br>實體卡交易'],
  ]));
  assert.deepStrictEqual(plain(r.rows.map((x) => x.amount)), [-150, -80, -20]);
});
test('HTML entity 解碼（&amp; &nbsp; &#數字;）', () => {
  const r = parseCtbcHtml(mail([['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/03<br>09:00', '$1&nbsp;元', 'A&amp;B&#20844;司', '餐飲美食<br>實體卡交易']]));
  assert.strictEqual(r.rows[0].merchant, 'A&B公司');
});
test('壞掉的日期或金額 → 記錯誤，不產生假資料', () => {
  const r = parseCtbcHtml(mail([
    ['LINE Pay信用卡<br>(正卡)', '0564', '日期不明', '$95 元', '測試', '餐飲美食<br>實體卡交易'],
    ['LINE Pay信用卡<br>(正卡)', '0564', '2026/11/26<br>08:50', '金額待確認', '測試', '餐飲美食<br>實體卡交易'],
  ]));
  assert.strictEqual(r.rows.length, 0);
  assert.strictEqual(r.errors.length, 2);
});
test('沒有交易表格 → 0 列', () => {
  const r = parseCtbcHtml('<html><body><p>你好</p><table><tr><td>a</td></tr></table></body></html>');
  assert.strictEqual(r.rows.length, 0);
  assert.strictEqual(r.errors.length, 0);
});

// ---------- 寄件者驗證 ----------
const GOOD_AUTH = 'mx.google.com; dkim=pass header.i=@inib.ctbcbank.com header.s=s1024 header.b="xxxx"; spf=pass (google.com: domain of return@inib.ctbcbank.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=return@inib.ctbcbank.com; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=inib.ctbcbank.com';
const FROM = '"=?utf-8?B?5Lit5ZyL5L+h6KiX6YqA6KGM?="<bank.csc@inib.ctbcbank.com>';
const hdrs = (list) => list.map(([name, value]) => ({ name, value }));
const V = (h) => plain(verifyCtbcSender(hdrs(h), 'ctbcbank.com'));

console.log('SenderCheck');
test('真實格式：通過', () => {
  const r = V([['Delivered-To', 'me@example.com'], ['ARC-Authentication-Results', 'i=1; mx.google.com; dkim=fail'], ['Authentication-Results', GOOD_AUTH], ['DKIM-Signature', 'd=inib.ctbcbank.com'], ['From', FROM]]);
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.dkimDomain, 'inib.ctbcbank.com');
  assert.strictEqual(r.fromDomain, 'inib.ctbcbank.com');
});
test('沒有 Authentication-Results → 不通過', () => {
  assert.strictEqual(V([['From', FROM]]).ok, false);
});
test('dkim=fail → 不通過', () => {
  const r = V([['Authentication-Results', GOOD_AUTH.replace('dkim=pass', 'dkim=fail')], ['From', FROM]]);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /DKIM 未通過/);
});
test('DKIM 通過但簽章網域是別人 → 不通過', () => {
  const r = V([['Authentication-Results', 'mx.google.com; dkim=pass header.i=@evil.example header.s=a; dmarc=fail'], ['From', FROM]]);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /簽章網域不符/);
});
test('相似網域 fakectbcbank.com、ctbcbank.com.evil.com → 不通過', () => {
  for (const d of ['fakectbcbank.com', 'ctbcbank.com.evil.com', 'xctbcbank.com']) {
    const r = V([['Authentication-Results', `mx.google.com; dkim=pass header.i=@${d} header.s=a`], ['From', `<bank.csc@${d}>`]]);
    assert.strictEqual(r.ok, false, d);
  }
});
test('寄件人在信裡塞假的 Authentication-Results（在 Gmail 那行下面）→ 只看最上面那行，不通過', () => {
  const r = V([['Authentication-Results', 'mx.google.com; dkim=fail header.i=@evil.example'], ['Authentication-Results', GOOD_AUTH], ['From', FROM]]);
  assert.strictEqual(r.ok, false);
});
test('最上面那行不是 mx.google.com → 不通過', () => {
  const r = V([['Authentication-Results', GOOD_AUTH.replace('mx.google.com', 'mx.evil.example')], ['From', FROM]]);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /不是 Gmail 加的/);
});
test('From 是別的網域（顯示名稱假冒中信）→ 不通過', () => {
  const r = V([['Authentication-Results', GOOD_AUTH], ['From', '"bank.csc@inib.ctbcbank.com" <phish@evil.example>']]);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /寄件網域不符/);
});
test('兩個 From → 不通過', () => {
  const r = V([['Authentication-Results', GOOD_AUTH], ['From', FROM], ['From', '<x@evil.example>']]);
  assert.strictEqual(r.ok, false);
});
test('ctbcbank.com 本身也可以', () => {
  const r = V([['Authentication-Results', 'mx.google.com; dkim=pass header.d=ctbcbank.com header.s=a'], ['From', 'service@ctbcbank.com']]);
  assert.strictEqual(r.ok, true, r.reason);
});

// ---------- 分類 ----------
const DEFAULTS = { '加油': ['中油'], '餐飲': ['摩斯', 'MOS', '全家'], '停車／監理': ['停車'], '數位／訂閱': ['APPLE'] };
const C = (m, st, rules) => plain(classifyTxn(m, st, rules || [], DEFAULTS));

console.log('Classify');
test('使用者規則優先於預設關鍵字', () => {
  assert.strictEqual(C('全家便利商店', '量販超市/食品', [{ keyword: '全家', category: '日用' }]).category, '日用');
});
test('預設關鍵字（英文不分大小寫）', () => {
  assert.strictEqual(C('Mos Burger 台北', '').category, '餐飲');
  assert.strictEqual(C('apple.com/bill', '').category, '數位／訂閱');
});
test('多個命中取最長關鍵字', () => {
  const r = C('中油停車場', '', [{ keyword: '中油停車', category: '停車／監理' }, { keyword: '中油', category: '加油' }]);
  assert.strictEqual(r.category, '停車／監理');
});
test('商店類型對照：餐飲美食 → 餐飲', () => {
  assert.deepStrictEqual(C('連支＊餐廳', '餐飲美食'), { category: '餐飲', by: 'storeType', keyword: '', unknownStoreType: false });
});
test('沒見過的商店類型 → 其他，並標記', () => {
  const r = C('連支＊商店', '百貨賣場/精品服飾');
  assert.strictEqual(r.category, '其他');
  assert.strictEqual(r.unknownStoreType, true);
});
test('沒有商店類型 → 其他，不標記', () => {
  assert.strictEqual(C('不知名', '').unknownStoreType, false);
});
test('使用者規則的分類不在清單裡 → 忽略', () => {
  assert.strictEqual(C('全家', '', [{ keyword: '全家', category: '亂寫' }]).category, '餐飲');
});
test('Firebase key 轉換：/ . # $ [ ] 換成全形', () => {
  assert.strictEqual(toFirebaseKey('交通汽修/停車'), '交通汽修／停車');
  assert.strictEqual(toFirebaseKey('a.b#c$d[e]'), 'a．b＃c＄d［e］');
});

console.log(`\n${passed} 通過，${failed} 失敗`);
process.exit(failed ? 1 : 0);
