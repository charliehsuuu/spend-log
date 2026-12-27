// 在電腦上測試 Apps Script 的純邏輯（解析、寄件者驗證、分類）。執行：node tests/run.js
// 測試資料都是照真實信件「結構」做的假資料，不含真實消費紀錄。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ctx = vm.createContext({ console });
for (const f of ['Parser.gs', 'SenderCheck.gs', 'Classify.gs', 'ApplePay.gs', 'Merge.gs', 'Recurring.gs', 'Statement.gs', 'Orders.gs', 'Invoices.gs', 'EsunPush.gs', 'BankPush.gs', 'Metro.gs', 'Receipts.gs', 'CathayMail.gs']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', f), 'utf8'), ctx, { filename: f });
}
// App 的花費提醒計算（第 4 階段）
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'budget.js'), 'utf8'), ctx, { filename: 'budget.js' });
const { parseCtbcHtml, verifyCtbcSender, classifyTxn, toFirebaseKey } = ctx;
const { parseApplePayPayload, cardFromName, safeEqual, findMergeCandidate, shiftMinutes, mergePatchForApplePay, mergePatchForEmail } = ctx;
const { recurringDueDate, recurringDue, recurringBackfill, lastDayOfMonth, parseStatementPayload, statementTxn, matchStatementRows, claimedTxnIds } = ctx;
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
  const r = C('連支＊商店', '生活繳費/外送/電商'); // 範圍太雜、刻意不對照的類型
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

// ---------- Apple Pay 捷徑資料 ----------
const NOW = '2026-12-01T12:30';
const AP = (body) => plain(parseApplePayPayload(body, NOW));

console.log('ApplePay');
test('一般資料：金額清洗、卡別、txnId、時間用收到的時間', () => {
  const r = AP({ token: 'x', merchant: '7-ELEVEN 測試門市', amount: 'NT$1,234.00', card: 'LINE Pay 信用卡', time: '2020-01-01 00:00' });
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.txnId, 'a_202612011230_1234_0564');
  assert.deepStrictEqual(r.txn, { date: NOW, amount: 1234, merchant: '7-ELEVEN 測試門市', merchantRaw: '7-ELEVEN 測試門市', category: '其他', card: '0564', cardName: '', source: 'applepay', storeType: '', txnType: '', note: '', merged: false });
});
test('各種台幣寫法都認得', () => {
  for (const [v, n] of [['$95', 95], ['NT$ 95', 95], ['95 元', 95], ['95.4', 95], ['95.5', 96], [95, 95], ['TWD 1,000', 1000], ['NT$\u00A095', 95]]) {
    const r = AP({ merchant: 'A', amount: v, card: '中油聯名卡' });
    assert.strictEqual(r.ok, true, `${v}: ${r.reason}`);
    assert.strictEqual(r.txn.amount, n, String(v));
  }
});
test('外幣不收（等銀行通知信用台幣入帳）', () => {
  for (const v of ['US$12.50', '¥1,200', 'JPY 1200', 'HK$30', '€9.99', '£5']) {
    const r = AP({ merchant: 'A', amount: v, card: 'LINE Pay' });
    assert.strictEqual(r.ok, false, v);
    assert.match(r.reason, /外幣/, v);
  }
});
test('金額有問題 → 不收；錯誤 log 只有「形狀」不含金額', () => {
  const bad = AP({ merchant: 'A', amount: '金額待確認', card: 'LINE Pay' });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.reason, /金額無法辨識/);
  assert.strictEqual(AP({ merchant: 'A', amount: '0', card: 'x' }).ok, false);
  assert.match(AP({ merchant: 'A', amount: '2000000', card: 'x' }).reason, /超出範圍/);
  const shape = AP({ merchant: '秘密店名', amount: 'NT$999x', card: 'x' }).shape;
  assert.strictEqual(JSON.stringify(shape).includes('秘密'), false);
  assert.strictEqual(shape.amount.includes('999'), true); // 數字被換成 9，看不出原本金額
});
test('卡別：LINE Pay / 0564 → 0564；中油 / 3638 → 3638；其他 → unknown 並保留卡名', () => {
  assert.strictEqual(cardFromName('LINE Pay信用卡'), '0564');
  assert.strictEqual(cardFromName('•••• 0564'), '0564');
  assert.strictEqual(cardFromName('line pay'), '0564');
  assert.strictEqual(cardFromName('中國信託中油聯名卡'), '3638');
  assert.strictEqual(cardFromName('Visa •••• 3638'), '3638');
  const r = AP({ merchant: 'A', amount: '10', card: '其他銀行 Visa 1111' });
  assert.strictEqual(r.txn.card, 'unknown');
  assert.strictEqual(r.txn.cardName, '其他銀行 Visa 1111');
  assert.strictEqual(r.txnId, 'a_202612011230_10_unknown');
});
test('店名：濾掉控制字元、零寬與雙向文字控制字元，限制 100 字；空的或不是字串 → 不收', () => {
  const r = AP({ merchant: 'A\u0000B\u202Eevil\u200B\nC', amount: '1', card: 'x' });
  assert.strictEqual(r.txn.merchant, 'A B evil C');
  assert.strictEqual(AP({ merchant: 'x'.repeat(300), amount: '1', card: 'x' }).txn.merchant.length, 100);
  assert.strictEqual(AP({ merchant: '   ', amount: '1', card: 'x' }).ok, false);
  assert.strictEqual(AP({ merchant: { a: 1 }, amount: '1', card: 'x' }).ok, false);
  assert.strictEqual(plain(parseApplePayPayload(null, NOW)).ok, false);
});
test('沒有店名（捷運進出站）：不記成消費，留下有沒有金額的紀錄', () => {
  const noAmt = AP({ merchant: '', amount: '', card: '中國信託LINE Pay御璽卡' });
  assert.strictEqual(noAmt.ok, false);
  assert.strictEqual(noAmt.txn, undefined);
  assert.deepStrictEqual(noAmt.tap, { at: NOW, card: '0564', cardName: '中國信託LINE Pay御璽卡', hasAmount: false, amount: 0, amountRaw: '', amountType: 'string' });
  const amt = AP({ amount: 'NT$30.00', card: 'LINE Pay' }).tap;
  assert.deepStrictEqual([amt.hasAmount, amt.amount, amt.amountRaw], [true, 30, 'NT$30.00']);
  assert.strictEqual(AP({ merchant: '', amount: 'NT$0', card: 'x' }).tap.hasAmount, false); // 0 元不算有金額
  assert.strictEqual(AP({ merchant: '', card: 'x' }).tap.amountType, 'undefined');
  assert.strictEqual(AP({ merchant: '', amount: null, card: 'x' }).tap.amountType, 'null');
  assert.strictEqual(AP({ merchant: 'A', amount: 'abc', card: 'x' }).tap, undefined); // 有店名、金額看不懂 → 照舊算失敗
});
test('收到時間格式不對 → 不收', () => {
  assert.strictEqual(plain(parseApplePayPayload({ merchant: 'A', amount: '1' }, '2026/12/01 12:30')).ok, false);
});
test('token 比對', () => {
  const s = 'Abcdefghijklmnopqrstuvwxyz012345';
  assert.strictEqual(safeEqual(s, s), true);
  assert.strictEqual(safeEqual(s.slice(0, -1) + '6', s), false);
  assert.strictEqual(safeEqual(s + 'x', s), false);
  assert.strictEqual(safeEqual(s.slice(0, 10), s), false);
  assert.strictEqual(safeEqual(undefined, s), false);
  assert.strictEqual(safeEqual('', ''), false);
  assert.strictEqual(safeEqual('anything', ''), false);
});

// ---------- 合併 ----------
const apTxn = (id, date, amount, card, extra) => Object.assign({ id, date, amount, card, source: 'applepay', merged: false, category: '其他', merchant: 'Apple Pay 店名' }, extra || {});

console.log('Merge');
test('時間加減分鐘：跨日、跨月、跨年', () => {
  assert.strictEqual(shiftMinutes('2026-12-01T00:05', -10), '2026-11-30T23:55');
  assert.strictEqual(shiftMinutes('2026-12-31T23:55', 10), '2027-01-01T00:05');
  assert.strictEqual(shiftMinutes('2026-02-28T23:59', 1), '2026-03-01T00:00');
});
test('同卡、同金額、10 分鐘內 → 合併；多筆取時間最近的', () => {
  const cands = [apTxn('a1', '2026-11-26T08:41', 95, '0564'), apTxn('a2', '2026-11-26T08:48', 95, '0564'), apTxn('a3', '2026-11-26T08:50', 140, '0564')];
  const r = findMergeCandidate({ date: '2026-11-26T08:50', amount: 95, card: '0564' }, cands, 'applepay', 10);
  assert.strictEqual(r && r.id, 'a2');
});
test('不合併的情況：超過 10 分鐘、不同卡、金額不同、已合併、來源不同、卡別不明', () => {
  const t = { date: '2026-11-26T08:50', amount: 95, card: '0564' };
  const none = (c) => assert.strictEqual(findMergeCandidate(t, [c], 'applepay', 10), null, JSON.stringify(c));
  none(apTxn('x', '2026-11-26T08:39', 95, '0564'));
  none(apTxn('x', '2026-11-26T08:50', 95, '3638'));
  none(apTxn('x', '2026-11-26T08:50', 96, '0564'));
  none(apTxn('x', '2026-11-26T08:50', 95, '0564', { merged: true }));
  none(apTxn('x', '2026-11-26T08:50', 95, '0564', { source: 'manual' }));
  none(apTxn('x', '2026-11-26T08:50', 95, 'unknown'));
  assert.strictEqual(findMergeCandidate({ date: t.date, amount: 95, card: 'unknown' }, [apTxn('x', t.date, 95, 'unknown')], 'applepay', 10), null);
});
test('同一封信兩筆一樣的消費 → 各自配到不同的 Apple Pay 交易', () => {
  const cands = [apTxn('a1', '2026-11-26T12:00', 50, '0564'), apTxn('a2', '2026-11-26T12:01', 50, '0564')];
  const used = {};
  const r1 = findMergeCandidate({ date: '2026-11-26T12:00', amount: 50, card: '0564' }, cands, 'applepay', 10, used);
  used[r1.id] = true;
  const r2 = findMergeCandidate({ date: '2026-11-26T12:00', amount: 50, card: '0564' }, cands, 'applepay', 10, used);
  assert.deepStrictEqual([r1.id, r2.id], ['a1', 'a2']);
  used[r2.id] = true;
  assert.strictEqual(findMergeCandidate({ date: '2026-11-26T12:00', amount: 50, card: '0564' }, cands, 'applepay', 10, used), null);
});
test('信件併進 Apple Pay：店名不動、補銀行資訊；只有「其他」才重新分類', () => {
  const row = { merchant: '連支＊餐廳', storeType: '餐飲美食', txnType: '行動支付' };
  const p = plain(mergePatchForApplePay(apTxn('a', 'x', 1, '0564'), row, 'msg1', '餐飲'));
  assert.deepStrictEqual(p, { storeType: '餐飲美食', txnType: '行動支付', emailMsgId: 'msg1', emailMerchant: '連支＊餐廳', merged: true, category: '餐飲' });
  const keep = plain(mergePatchForApplePay(apTxn('a', 'x', 1, '0564', { category: '購物' }), row, 'msg1', '餐飲'));
  assert.strictEqual('category' in keep, false);
  assert.strictEqual('merchant' in keep, false);
});
test('Apple Pay 晚到、併進既有的 Email 交易：店名換成 Apple Pay 的，銀行店名留著', () => {
  const email = { merchant: '連支＊餐廳', merchantRaw: '連支＊餐廳', category: '其他' };
  const p = plain(mergePatchForEmail(email, { merchant: '摩斯漢堡 測試店' }, '餐飲'));
  assert.deepStrictEqual(p, { merchant: '摩斯漢堡 測試店', merchantRaw: '摩斯漢堡 測試店', emailMerchant: '連支＊餐廳', merged: true, category: '餐飲' });
});
test('v10：通知信併進用＋記的（同卡、同金額、3 天內）；分類、店名照手動的', () => {
  const W = ctx.CONFIG ? ctx.CONFIG.MANUAL_MERGE_WINDOW_MIN : 3 * 24 * 60;
  const man = (id, date, amount, card, extra) => Object.assign(apTxn(id, date, amount, card), { source: 'manual' }, extra || {});
  const t = { date: '2026-12-13T09:00', amount: 2396, card: '0564' };
  const cands = [man('m1', '2026-12-12T23:05', 2396, '0564', { category: '福委墊款', merchant: 'momo 衛生紙' })];
  assert.strictEqual(findMergeCandidate(t, cands, 'manual', W).id, 'm1');
  const none = (c) => assert.strictEqual(findMergeCandidate(t, [c], 'manual', W), null, JSON.stringify(c));
  none(man('x', '2026-12-09T08:00', 2396, '0564')); // 超過 3 天
  none(man('x', '2026-12-12T23:05', 2396, '3638')); // 不同卡
  none(man('x', '2026-12-12T23:05', 2396, 'cash')); // 現金不會跟信合併
  none(man('x', '2026-12-12T23:05', 2395, '0564')); // 金額不同
  none(man('x', '2026-12-12T23:05', 2396, '0564', { merged: true })); // 已經合併過
  none(Object.assign(man('x', '2026-12-12T23:05', 2396, '0564'), { source: 'recurring' })); // 固定支出不動
  const p = plain(ctx.mergePatchForManual(cands[0], { merchant: '連支＊ｍｏｍｏ', storeType: '百貨賣場', txnType: '非實體卡交易' }, 'msg9'));
  assert.deepStrictEqual(p, { storeType: '百貨賣場', txnType: '非實體卡交易', emailMsgId: 'msg9', emailMerchant: '連支＊ｍｏｍｏ', merged: true });
});

console.log('\nRecurring（固定支出）');
const mortgage = { name: '測試房貸', amount: 10000, day: 'end', category: '房貸', card: 'fubon', startMonth: '2026-12', active: true };
test('月底：大月、小月、2 月、閏年', () => {
  assert.strictEqual(recurringDueDate('end', '2026-12'), '2026-12-31');
  assert.strictEqual(recurringDueDate('end', '2027-04'), '2027-04-30');
  assert.strictEqual(recurringDueDate('end', '2027-02'), '2027-02-28');
  assert.strictEqual(recurringDueDate('end', '2028-02'), '2028-02-29');
  assert.strictEqual(recurringDueDate(31, '2027-02'), '2027-02-28');
  assert.strictEqual(recurringDueDate(5, '2027-01'), '2027-01-05');
  assert.strictEqual(lastDayOfMonth('2026-11'), 30);
});
test('還沒到月底不記；月底當天記一筆', () => {
  assert.strictEqual(recurringDue({ loan1: mortgage }, '2026-12-30', {}).length, 0);
  const due = plain(recurringDue({ loan1: mortgage }, '2026-12-31', {}));
  assert.strictEqual(due.length, 1);
  assert.strictEqual(due[0].txnId, 'r_loan1_202612');
  assert.deepStrictEqual(due[0].txn, { date: '2026-12-31T12:00', amount: 10000, merchant: '測試房貸', merchantRaw: '測試房貸', category: '房貸', card: 'fubon', source: 'recurring', storeType: '', txnType: '', note: '', merged: false, recurringId: 'loan1' });
});
test('記過的不再記（刪掉交易也不補回來）；漏跑時隔月補上個月的', () => {
  assert.strictEqual(recurringDue({ loan1: mortgage }, '2026-12-31', { loan1_202612: true }).length, 0);
  const late = plain(recurringDue({ loan1: mortgage }, '2027-01-02', {}));
  assert.deepStrictEqual(late.map((d) => d.txnId), ['r_loan1_202612']);
});
test('不補 startMonth 之前的月份；停用、金額不對、分類不認得的處理', () => {
  assert.strictEqual(recurringDue({ loan1: mortgage }, '2026-12-01', {}).length, 0); // 11 月在 startMonth 之前
  assert.strictEqual(recurringDue({ x: Object.assign({}, mortgage, { active: false }) }, '2026-12-31', {}).length, 0);
  assert.strictEqual(recurringDue({ x: Object.assign({}, mortgage, { amount: 0 }) }, '2026-12-31', {}).length, 0);
  assert.strictEqual(recurringDue({ x: Object.assign({}, mortgage, { startMonth: '' }) }, '2026-12-31', {}).length, 0);
  const odd = plain(recurringDue({ x: Object.assign({}, mortgage, { category: '亂寫', card: '??' }) }, '2026-12-31', {}));
  assert.strictEqual(odd[0].txn.category, '其他');
  assert.strictEqual(odd[0].txn.card, 'cash');
});

console.log('\nStatement（帳單匯入）');
const stmt = (rows, extra) => Object.assign({ action: 'statement', bank: 'esun', month: '2026-10', rows }, extra || {});
test('正常的帳單：每筆有穩定的 ID；同一天同金額同店名的兩筆各自不同', () => {
  const rows = [
    { date: '2026-10-05', amount: 3200, merchant: '測試人壽保險費' },
    { date: '2026-10-05', amount: 3200, merchant: '測試人壽保險費' },
    { date: '2026-10-20', amount: -150, merchant: '測試退款' },
  ];
  const a = plain(parseStatementPayload(stmt(rows)));
  const b = plain(parseStatementPayload(stmt(rows)));
  assert.strictEqual(a.ok, true);
  assert.deepStrictEqual(a, b);
  assert.strictEqual(a.rows.length, 3);
  assert.notStrictEqual(a.rows[0].id, a.rows[1].id);
  assert.ok(/^s_esun_20261005_3200_[0-9a-f]{8}_0$/.test(a.rows[0].id), a.rows[0].id);
  assert.ok(/_1$/.test(a.rows[1].id));
  assert.ok(/^s_esun_20261020_n150_/.test(a.rows[2].id));
  assert.ok(!/[.#$\[\]\/]/.test(a.rows.map((r) => r.id).join('')), 'ID 不能有 Firebase 不允許的字元');
});
test('帳單的一筆 → 交易：玉山卡、帳單匯入、中午 12 點', () => {
  const r = plain(parseStatementPayload(stmt([{ date: '2026-10-05', amount: 3200, merchant: '測試人壽保險費' }]))).rows[0];
  const t = plain(statementTxn('2026-10', r, '保險'));
  assert.deepStrictEqual(t, { date: '2026-10-05T12:00', amount: 3200, merchant: '測試人壽保險費', merchantRaw: '測試人壽保險費', category: '保險', card: 'esun', source: 'statement', storeType: '', txnType: '', note: '', merged: false, statementMonth: '2026-10' });
});
test('資料有問題就整批不收', () => {
  const bad = (rows, extra) => plain(parseStatementPayload(stmt(rows, extra))).ok;
  assert.strictEqual(bad([{ date: '2026-10-05', amount: 1, merchant: 'A' }], { bank: 'ctbc' }), false);
  assert.strictEqual(bad([{ date: '2026-10-05', amount: 1, merchant: 'A' }], { month: '2026-13' }), false);
  assert.strictEqual(bad([]), false);
  assert.strictEqual(bad([{ date: '2026-02-30', amount: 1, merchant: 'A' }]), false);
  assert.strictEqual(bad([{ date: '2026-10-05', amount: '1', merchant: 'A' }]), false);
  assert.strictEqual(bad([{ date: '2026-10-05', amount: 0, merchant: 'A' }]), false);
  assert.strictEqual(bad([{ date: '2026-10-05', amount: 2000000, merchant: 'A' }]), false);
  assert.strictEqual(bad([{ date: '2026-10-05', amount: 1, merchant: '  ' }]), false);
  assert.strictEqual(bad(new Array(201).fill({ date: '2026-10-05', amount: 1, merchant: 'A' })), false);
});
test('補記：設定從 12 月開始，補 9～11 月月底；記過的、還沒到的不補', () => {
  const items = { loan1: mortgage };
  const b = plain(recurringBackfill(items, '2026-09', '2026-12-01', {}));
  assert.deepStrictEqual(b.map((d) => d.txn.date), ['2026-09-30T12:00', '2026-10-31T12:00', '2026-11-30T12:00']);
  assert.deepStrictEqual(b.map((d) => d.txnId), ['r_loan1_202609', 'r_loan1_202610', 'r_loan1_202611']);
  assert.strictEqual(recurringBackfill(items, '2026-09', '2026-12-01', { loan1_202610: true }).length, 2);
  assert.strictEqual(recurringBackfill(items, '2026-12', '2026-12-31', {}).length, 0); // 12 月起交給每小時的自動記帳
  assert.strictEqual(recurringBackfill(items, '2026-09', '2026-10-15', {}).length, 1); // 10/31 還沒到
});
test('中信帳單：每筆要帶卡別（0564／3638），ID 含卡別；富邦卡固定 fubon_card', () => {
  const c = plain(parseStatementPayload({ bank: 'ctbc', month: '2026-09', rows: [{ date: '2026-09-03', amount: 120, merchant: '測試店', card: '0564' }] }));
  assert.strictEqual(c.ok, true);
  assert.ok(/^s_0564_20260903_120_/.test(c.rows[0].id));
  assert.strictEqual(plain(parseStatementPayload({ bank: 'ctbc', month: '2026-09', rows: [{ date: '2026-09-03', amount: 120, merchant: '測試店' }] })).ok, false);
  assert.strictEqual(plain(parseStatementPayload({ bank: 'ctbc', month: '2026-09', rows: [{ date: '2026-09-03', amount: 120, merchant: '測試店', card: '9999' }] })).ok, false);
  const f = plain(parseStatementPayload({ bank: 'fubon', month: '2026-11', rows: [{ date: '2026-10-10', amount: 3714, merchant: '測試量販店' }] }));
  assert.strictEqual(f.rows[0].card, 'fubon_card');
  assert.strictEqual(plain(statementTxn('2026-11', f.rows[0], '購物')).card, 'fubon_card');
});
test('跟 App 裡已記的比對：同卡、同金額、差 3 天內才算同一筆；每筆只配一次', () => {
  const rows = plain(parseStatementPayload({ bank: 'ctbc', month: '2026-10', rows: [
    { date: '2026-10-05', amount: 95, merchant: '店A', card: '0564' },
    { date: '2026-10-05', amount: 95, merchant: '店A', card: '0564' },
    { date: '2026-10-06', amount: 300, merchant: '店B', card: '0564' },
    { date: '2026-10-07', amount: 500, merchant: '店C', card: '3638' },
    { date: '2026-10-08', amount: 60, merchant: '店D', card: '0564' },
  ] })).rows;
  const existing = [
    { id: 'e_1', date: '2026-10-05T08:50', amount: 95, card: '0564', source: 'email' },
    { id: 'e_2', date: '2026-10-07T12:00', amount: 300, card: '0564', source: 'email' }, // 差 1 天 → 算
    { id: 'e_3', date: '2026-10-07T19:00', amount: 500, card: '0564', source: 'email' }, // 卡別不同 → 不算
    { id: 'r_1', date: '2026-10-08T12:00', amount: 60, card: '0564', source: 'recurring' }, // 固定支出不算
    { id: 'a_1', date: '2026-10-12T09:00', amount: 60, card: '0564', source: 'applepay' }, // 差 4 天 → 不算
  ];
  const m = plain(matchStatementRows(rows, existing)).map((x) => x.match);
  assert.deepStrictEqual(m, ['e_1', null, 'e_2', null, null]);
});
test('網購：通知信是下單那天、帳單晚 2～3 天 → 放寬後配到，並回報差幾天', () => {
  const rows = plain(parseStatementPayload({ bank: 'ctbc', month: '2026-11', rows: [
    { date: '2026-11-03', amount: 1990, merchant: '測試網路商店ＥＣＡ', card: '0564' },
    { date: '2026-11-08', amount: 450, merchant: '測試網購', card: '0564' },
  ] })).rows;
  const existing = [
    { id: 'e_1', date: '2026-11-01T13:40', amount: 1990, card: '0564', source: 'email' }, // 差 2 天
    { id: 'e_2', date: '2026-11-05T21:00', amount: 450, card: '0564', source: 'email' }, // 差 3 天
  ];
  const m = plain(matchStatementRows(rows, existing));
  assert.deepStrictEqual(m.map((x) => [x.match, x.diff]), [['e_1', 2], ['e_2', 3]]);
});
test('先配差 1 天內的：常見的同金額消費不會被放寬的那一輪搶走', () => {
  // 帳單 10/10 那筆 60 沒有通知信；10/8 那筆有。逐筆一次放寬到 3 天的話，10/10 會先搶走 10/8 的通知信
  const rows = plain(parseStatementPayload({ bank: 'ctbc', month: '2026-10', rows: [
    { date: '2026-10-10', amount: 60, merchant: '測試捷運', card: '0564' },
    { date: '2026-10-08', amount: 60, merchant: '測試捷運', card: '0564' },
  ] })).rows;
  const existing = [{ id: 'e_8', date: '2026-10-08T08:10', amount: 60, card: '0564', source: 'email' }];
  const m = plain(matchStatementRows(rows, existing));
  assert.deepStrictEqual(m.map((x) => [x.match, x.diff]), [[null, null], ['e_8', 0]]);
});
test('已經被其他期帳單配過的通知信，不再拿來配；這份帳單自己配過的可以', () => {
  const rows = plain(parseStatementPayload({ bank: 'ctbc', month: '2026-11', rows: [
    { date: '2026-10-14', amount: 300, merchant: '測試店', card: '0564' },
  ] })).rows;
  const existing = [{ id: 'e_1', date: '2026-10-12T12:00', amount: 300, card: '0564', source: 'email' }];
  const meta = { s_0564_20261012_300_aaaaaaaa_0: 'e_1', s_0564_20261001_80_bbbbbbbb_0: true };
  const claimed = plain(claimedTxnIds(meta, rows));
  assert.deepStrictEqual(claimed, { e_1: true });
  assert.strictEqual(plain(matchStatementRows(rows, existing, claimed))[0].match, null);
  // 同一份帳單重跑：自己的列配過 e_1，不算「其他帳單配過」
  const own = plain(claimedTxnIds({ [rows[0].id]: 'e_1' }, rows));
  assert.deepStrictEqual(own, {});
  assert.strictEqual(plain(matchStatementRows(rows, existing, own))[0].match, 'e_1');
});
test('新分類：保費歸「保險」', () => {
  assert.strictEqual(classifyTxn('國泰人壽保險費', '', [], { '保險': ['人壽', '保險'] }).category, '保險');
});

// ---------- 第 4 階段：分類 ----------
console.log('Phase 4 classify');
test('分類「特殊」可以用在自訂規則', () => {
  assert.strictEqual(classifyTxn('某某修車廠', '', [{ keyword: '修車', category: '特殊' }], {}).category, '特殊');
});
test('新分類「孝親費」：固定支出和自訂規則都認得，不會變成「其他」', () => {
  const r = plain(ctx.normalizeRecurring('parents', { name: '孝親費', amount: 10000, day: 5, category: '孝親費', card: 'cash', startMonth: '2026-12', active: true }));
  assert.strictEqual(r.category, '孝親費');
  assert.strictEqual(classifyTxn('轉帳給媽媽', '', [{ keyword: '媽媽', category: '孝親費' }], {}).category, '孝親費');
  assert.ok(!ctx.SpendBudget.FIXED_CATS.includes('孝親費')); // Charlie 決定不算固定支出
});
test('商店類型：百貨服飾 → 購物、量販超市 → 日用、醫療/繳費 → 醫療', () => {
  assert.strictEqual(classifyTxn('某某百貨', '百貨賣場/精品服飾', [], {}).category, '購物');
  assert.strictEqual(classifyTxn('某某量販', '量販超市/食品', [], {}).category, '日用');
  assert.strictEqual(classifyTxn('暫無商店資訊', '醫療/繳費', [], {}).category, '醫療');
});
test('店名同時含兩個關鍵字時取比較長的（網路家庭分期 → 分期、小北百貨 → 日用）', () => {
  const kw = { '購物': ['網路家庭', '百貨'], '日用': ['小北百貨'], '分期': ['分期', '網路家庭分期'] };
  assert.strictEqual(classifyTxn('網路家庭分期03-12', '', [], kw).category, '分期');
  assert.strictEqual(classifyTxn('網路家庭國際資訊', '', [], kw).category, '購物');
  assert.strictEqual(classifyTxn('小北百貨－中山店', '', [], kw).category, '日用');
});

// ---------- 第 4 階段：花費提醒（budget.js）----------
console.log('Budget');
const B = ctx.SpendBudget;
const tx = (date, amount, category) => ({ date: date + 'T12:00', amount, category });

test('預算：沒設定用預設；金額不合理用預設；on:false 才算關掉', () => {
  assert.deepStrictEqual(plain(B.resolveBudgets(null)).map((b) => [b.id, b.amount, b.on]), [['food', 7000, true], ['shop', 4000, true]]);
  const s = plain(B.resolveBudgets({ food: { amount: 6500, on: true }, shop: { amount: -3, on: false } }));
  assert.deepStrictEqual(s.map((b) => [b.id, b.amount, b.on]), [['food', 6500, true], ['shop', 4000, false]]);
  assert.strictEqual(plain(B.resolveBudgets({ food: { amount: 'abc' } }))[0].amount, 7000);
});
test('這個月：正常、花太快、快用完、超過（12/15，到昨天過了 14 天）', () => {
  const ok = B.budgetStatus(3000, 2900, 7000, '2026-12', '2026-12-15');
  assert.strictEqual(ok.level, 'ok'); // 2,900 ÷ 14 × 31 ≈ 6,421
  assert.strictEqual(ok.perDayLeft, 235); // 4,000 ÷ 17 天（含今天）
  const fast = B.budgetStatus(4600, 4600, 7000, '2026-12', '2026-12-15');
  assert.deepStrictEqual([fast.level, fast.projected], ['fast', 10186]);
  assert.strictEqual(B.budgetStatus(5600, 5600, 7000, '2026-12', '2026-12-15').level, 'near'); // 剛好八成
  assert.strictEqual(B.budgetStatus(5599, 3000, 7000, '2026-12', '2026-12-15').level, 'ok');
  const over = B.budgetStatus(7200, 7000, 7000, '2026-12', '2026-12-15');
  assert.deepStrictEqual([over.level, over.over], ['over', 200]);
});
test('月初前 5 天不判斷花太快；過去的月份只結算', () => {
  assert.strictEqual(B.budgetStatus(1500, 1500, 7000, '2026-12', '2026-12-03').level, 'ok');
  assert.strictEqual(B.budgetStatus(1500, 1500, 7000, '2026-12', '2026-12-06').level, 'fast'); // 1,500 ÷ 5 × 31 = 9,300
  const past = B.budgetStatus(9000, 9000, 7000, '2026-09', '2026-12-02');
  assert.deepStrictEqual([past.level, past.past, past.over], ['over', true, 2000]);
  assert.strictEqual(B.budgetStatus(6000, 6000, 7000, '2026-11', '2026-12-02').level, 'ok');
});
test('提醒文字', () => {
  const s = (spent, before, ym, today) => B.statusText(B.budgetStatus(spent, before, 7000, ym, today));
  assert.strictEqual(s(7200, 7000, '2026-12', '2026-12-15'), '已經超過預算 200 元');
  assert.strictEqual(s(5600, 5600, '2026-12', '2026-12-15'), '已經用掉 80%，還剩 1,400 元；接下來每天 82 元以內');
  assert.strictEqual(s(4600, 4600, '2026-12', '2026-12-15'), '花太快：照這個速度月底約 10,186 元，會超過 3,186 元。接下來每天 141 元以內就不會超過');
  assert.strictEqual(s(3000, 2900, '2026-12', '2026-12-15'), '正常，還剩 4,000 元（每天約 235 元）');
  assert.strictEqual(s(9000, 9000, '2026-09', '2026-12-02'), '這個月超過預算 2,000 元');
  assert.strictEqual(s(6000, 6000, '2026-11', '2026-12-02'), '在預算內，剩下 1,000 元');
});
test('一個月：購物・日用合併算、退款扣回、特殊不算進預算、固定支出合計', () => {
  const txns = [
    tx('2026-12-01', 10000, '房貸'), tx('2026-12-01', 3000, '保險'), tx('2026-12-01', 500, '利息'),
    tx('2026-12-02', 135, '餐飲'), tx('2026-12-02', -55, '餐飲'),
    tx('2026-12-02', 600, '購物'), tx('2026-12-03', 400, '日用'),
    tx('2026-12-02', 6000, '特殊'), tx('2026-12-01', 50000, '特殊'),
    tx('2026-12-02', 1000, '分期'), tx('2026-12-02', 330, '數位／訂閱'), // 分期、App 訂閱不算固定支出
    tx('2026-11-30', 999, '餐飲'), // 別的月份不算
  ];
  const m = plain(B.summarizeMonth(txns, '2026-12', '2026-12-03', null));
  assert.deepStrictEqual(m.budgets.map((b) => [b.id, b.spent]), [['food', 80], ['shop', 1000]]);
  assert.deepStrictEqual(m.fixed.items, [{ cat: '房貸', amount: 10000 }, { cat: '保險', amount: 3000 }, { cat: '利息', amount: 500 }]);
  assert.deepStrictEqual([m.fixed.total, m.total, m.count], [13500, 71910, 11]);
  assert.deepStrictEqual(m.special.items.map((t) => t.amount), [50000, 6000]); // 依日期排
  assert.strictEqual(m.worst, 'ok');
  const off = plain(B.summarizeMonth(txns, '2026-12', '2026-12-03', { shop: { amount: 4000, on: false } }));
  assert.deepStrictEqual(off.budgets.map((b) => b.id), ['food']);
  assert.strictEqual(plain(B.summarizeMonth([tx('2026-12-02', 7500, '餐飲')], '2026-12', '2026-12-03', null)).worst, 'bad');
});
test('福委墊款：不算總額、預算、固定支出占比、特殊支出', () => {
  const txns = [
    tx('2026-12-01', 10000, '房貸'), tx('2026-12-02', 600, '日用'),
    tx('2026-12-13', 2396, '福委墊款'), tx('2026-12-13', 500, '福委墊款'),
  ];
  const m = plain(B.summarizeMonth(txns, '2026-12', '2026-12-13', null));
  assert.deepStrictEqual([m.total, m.count], [10600, 2]);
  assert.deepStrictEqual(m.budgets.map((b) => [b.id, b.spent]), [['food', 0], ['shop', 600]]);
  assert.strictEqual(m.fixed.share, 10000 / 10600);
  assert.deepStrictEqual(plain(B.personal(txns)).map((t) => t.category), ['房貸', '日用']);
});
test('福委墊款：待請款不分月份、已請款只列這個月、改掉分類的不殘留', () => {
  const a = (id, date, amount, reimbursed, category = '福委墊款') => ({ id, date: date + 'T12:00', amount, category, reimbursed });
  const all = [
    a('old', '2026-11-20', 800, false), // 上個月墊、還沒拿回來 → 要看得到
    a('oldDone', '2026-11-21', 300, true), // 上個月、已請款 → 不列
    a('tp', '2026-12-13', 2396, false),
    a('done', '2026-12-05', 450, true),
    a('changed', '2026-12-06', 999, false), // 查詢結果還是舊的，但這個月已經改成日用
  ];
  const month = [all[2], all[3], a('changed', '2026-12-06', 999, false, '日用'), a('x', '2026-12-01', 100, false, '餐飲')];
  const s = plain(B.advanceSummary(all, month, '2026-12'));
  assert.deepStrictEqual(s.pending.items.map((t) => t.id), ['old', 'tp']);
  assert.strictEqual(s.pending.total, 3196);
  assert.deepStrictEqual(s.done.items.map((t) => t.id), ['done']);
  assert.strictEqual(s.done.total, 450);
  // 查詢還沒回來（null）：只用這個月的
  assert.deepStrictEqual(plain(B.advanceSummary(null, month, '2026-12')).pending.items.map((t) => t.id), ['tp']);
});
test('加油（1.13.0）：這個月 0 次也顯示上個月和上次在哪加', () => {
  const f = (id, date, amount, merchant, category = '加油') => ({ id, date: date + 'T18:00', amount, merchant, category });
  const all = [
    f('o1', '2026-10-22', 1136, '北基江翠加油站'),
    f('n1', '2026-11-09', 1123, 'LINE PAY－加油站人工'),
    f('n2', '2026-11-29', 1035, '陽光市民加油站'),
    f('n3', '2026-11-29', 250, 'LINE PAY－加油站人工'),
    f('nr', '2026-11-30', -100, '陽光市民加油站'), // 退款：金額扣掉，不算一次
  ];
  const dec = [f('x', '2026-12-03', 120, '全家', '餐飲')];
  const s = plain(B.fuelSummary(all, dec, '2026-12'));
  assert.deepStrictEqual([s.count, s.total], [0, 0]);
  assert.deepStrictEqual([s.prev.ym, s.prev.count, s.prev.total], ['2026-11', 3, 2308]);
  assert.strictEqual(s.last.id, 'n2'); // 同一天兩筆：日期一樣，取排序後第一筆，退款不算
  // 這個月有加油：這個月的資料比較新，優先；剛改掉分類的不算
  const dec2 = [f('d1', '2026-12-18', 1200, '台塑石油'), f('n2x', '2026-12-02', 999, '改成其他了', '其他')];
  const all2 = [...all, f('n2x', '2026-12-02', 999, '舊的加油')];
  const s2 = plain(B.fuelSummary(all2, dec2, '2026-12'));
  assert.deepStrictEqual([s2.count, s2.total, s2.last.id], [1, 1200, 'd1']);
  // 看過去的月份：上次加油不會跑到之後的月份
  const s3 = plain(B.fuelSummary(all, [], '2026-10'));
  assert.deepStrictEqual([s3.count, s3.total, s3.prev.ym, s3.prev.count, s3.last.id], [1, 1136, '2026-09', 0, 'o1']);
  // 查詢還沒回來（null）：只用這個月的
  assert.strictEqual(plain(B.fuelSummary(null, dec2, '2026-12')).count, 1);
  assert.strictEqual(B.fuelSummary(null, [], '2026-12').last, null);
});
test('每月平均（1.13.0）：這個月以前、有資料的月份平均；沒花的月份算 0；這個月和福委墊款不算', () => {
  const t = (date, amount, category) => ({ date: date + 'T12:00', amount, category });
  const hist = [
    t('2026-09-05', 9028, '餐飲'), t('2026-10-05', 6936, '餐飲'), t('2026-11-05', 6361, '餐飲'),
    t('2026-10-10', 8417, '保險'), t('2026-11-10', 7439, '保險'), t('2026-09-10', 1099, '保險'),
    t('2026-11-20', 1460, '醫療'), // 只有一個月有：3 個月平均
    t('2026-11-21', 999, '福委墊款'), // 不算
    t('2026-12-01', 10000, '孝親費'), // 這個月：不算
    t('2026-05-01', 5000, '餐飲'), // 超過 6 個月：不算
  ];
  const a = plain(B.monthlyAverages(hist, '2026-12'));
  assert.deepStrictEqual(a.months, ['2026-09', '2026-10', '2026-11']); // 6 月～8 月沒資料，不算進去
  assert.deepStrictEqual([a.avg['餐飲'], a.avg['保險'], a.avg['醫療']], [7442, 5652, 487]);
  assert.ok(!('孝親費' in a.avg) && !('福委墊款' in a.avg));
  assert.deepStrictEqual(plain(B.monthlyAverages([], '2026-12')), { months: [], avg: {} });
  // 看 11 月：用 11 月以前 6 個月（5～10 月），5 月那筆這次就算進去
  assert.deepStrictEqual(plain(B.monthlyAverages(hist, '2026-11')).months, ['2026-05', '2026-09', '2026-10']);
  assert.strictEqual(B.monthsBefore('2027-02', 3), '2026-11');
  assert.strictEqual(B.monthRangeText(['2026-09', '2026-10', '2026-11']), '9～11 月');
  assert.strictEqual(B.monthRangeText(['2026-11']), '11 月');
  assert.strictEqual(B.monthRangeText(['2026-12', '2027-01']), '2026/12～2027/1');
});
test('玉山帳單提醒：10 號以後、上個月還沒匯入才出現；跨年也算對', () => {
  assert.strictEqual(B.statementReminder('2026-12-09', {}), null); // 還沒到 10 號
  assert.deepStrictEqual(plain(B.statementReminder('2026-12-10', { esun_202610: { rows: 1 } })), { bank: 'esun', ym: '2026-11', month: 11, key: 'esun_202611' });
  assert.strictEqual(B.statementReminder('2026-12-15', { esun_202611: { rows: 1 } }), null); // 記過了
  assert.strictEqual(plain(B.statementReminder('2027-01-12', null)).ym, '2026-12');
  assert.strictEqual(B.prevMonth('2027-01'), '2026-12');
});

// ---------- 1.7.0：三餐提醒（meals.js）----------
console.log('\n三餐提醒（meals.js）');
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'meals.js'), 'utf8'), ctx, { filename: 'meals.js' });
const M = ctx.SpendMeals;
const meal = (date, extra) => Object.assign({ date, category: '餐飲', source: 'manual', merged: false }, extra || {});
const asked = (list) => plain(list).map((x) => `${x.day.slice(5)} ${x.label}`);
// 只看 12/14：前面 12/11～12/13 沒有資料，本來就會問，這幾個測試不看它們
const on14 = (list) => asked(list).filter((x) => x.startsWith('12-14'));
test('時段：5 點前算前一天晚餐（宵夜）；11、16 點是分界', () => {
  const s = (d) => { const r = plain(M.mealSlotOf(d)); return `${r.day} ${r.slot}`; };
  assert.strictEqual(s('2026-12-12T04:59'), '2026-12-11 dinner');
  assert.strictEqual(s('2026-12-12T05:00'), '2026-12-12 breakfast');
  assert.strictEqual(s('2026-12-12T10:59'), '2026-12-12 breakfast');
  assert.strictEqual(s('2026-12-12T11:00'), '2026-12-12 lunch');
  assert.strictEqual(s('2026-12-12T15:59'), '2026-12-12 lunch');
  assert.strictEqual(s('2026-12-12T16:00'), '2026-12-12 dinner');
  assert.strictEqual(s('2027-01-01T00:30'), '2026-12-31 dinner'); // 跨年
  assert.strictEqual(M.mealSlotOf('不是日期'), null);
});
test('前一天少早餐：隔天 16:00 以後才問；今天的不問', () => {
  const txns = [meal('2026-12-14T12:10'), meal('2026-12-14T19:00')];
  assert.deepStrictEqual(on14(M.missingMeals('2026-12-15T09:00', txns)), []); // 通知信還沒到
  assert.deepStrictEqual(on14(M.missingMeals('2026-12-15T15:59', txns)), []);
  assert.deepStrictEqual(on14(M.missingMeals('2026-12-15T16:00', txns)), ['12-14 早餐']);
  assert.ok(!asked(M.missingMeals('2026-12-15T20:00', txns)).some((x) => x.startsWith('12-15'))); // 今天的不問
});
test('那天的中信通知信已經讀進來 → 不用等到 16:00', () => {
  const txns = [meal('2026-12-14T08:30'), meal('2026-12-14T12:10', { source: 'email' })];
  assert.deepStrictEqual(on14(M.missingMeals('2026-12-15T13:00', txns)), ['12-14 晚餐']);
  const merged = [meal('2026-12-14T08:30'), meal('2026-12-14T19:00', { source: 'applepay', merged: true })];
  assert.deepStrictEqual(on14(M.missingMeals('2026-12-15T13:00', merged)), ['12-14 午餐']); // Apple Pay 已跟通知信合併也算
});
test('不是餐飲的不算吃過；宵夜算前一天晚餐；便利商店、飲料只要是餐飲就算', () => {
  const txns = [
    meal('2026-12-14T08:30'),
    meal('2026-12-14T12:10', { category: '交通' }),
    meal('2026-12-15T00:40'), // 12/14 的宵夜
  ];
  assert.deepStrictEqual(on14(M.missingMeals('2026-12-15T17:00', txns)), ['12-14 午餐']);
});
test('回答過的不再問；設定關掉的餐不問', () => {
  const txns = [meal('2026-12-14T12:10')];
  const now = '2026-12-15T17:00';
  assert.deepStrictEqual(on14(M.missingMeals(now, txns, { '2026-12-14': { breakfast: { reason: 'skipped' } } })), ['12-14 晚餐']);
  assert.deepStrictEqual(on14(M.missingMeals(now, txns, null, { breakfast: false })), ['12-14 晚餐']);
  assert.ok(!asked(M.missingMeals(now, txns, null, { breakfast: false })).some((x) => x.endsWith('早餐')));
  assert.deepStrictEqual(plain(M.resolvePrefs({ lunch: false })), { breakfast: true, lunch: false, dinner: true });
});
test('沒回答的每天再問，只往回 7 天；12/11 以前的不問', () => {
  const all = asked(M.missingMeals('2026-12-20T17:00', []));
  assert.strictEqual(all[0], '12-13 早餐'); // 7 天前
  assert.strictEqual(all[all.length - 1], '12-19 晚餐'); // 到昨天
  assert.strictEqual(all.length, 7 * 3);
  assert.deepStrictEqual(asked(M.missingMeals('2026-12-12T17:00', [])), ['12-11 早餐', '12-11 午餐', '12-11 晚餐']);
  assert.deepStrictEqual(asked(M.missingMeals('2026-12-11T20:00', [])), []);
});
test('跨月：12/31 的晚餐在 1/1 下午問', () => {
  const txns = [meal('2026-12-31T08:00'), meal('2026-12-31T12:00')];
  assert.deepStrictEqual(asked(M.missingMeals('2027-01-01T16:30', txns)).slice(-1), ['12-31 晚餐']);
});
test('回答：只收四種；「其他」要打字，最多 50 字', () => {
  assert.deepStrictEqual(plain(M.answerOf('voucher')), { reason: 'voucher' });
  assert.deepStrictEqual(plain(M.answerOf('cash', '不要')), { reason: 'cash' });
  assert.strictEqual(M.answerOf('other', '   '), null);
  assert.strictEqual(plain(M.answerOf('other', '  公司請客 ')).note, '公司請客');
  assert.strictEqual(plain(M.answerOf('other', '字'.repeat(80))).note.length, 50);
  assert.strictEqual(M.answerOf('hack'), null);
});

// ---------- 1.10.0：網購訂單＋請你確認（Orders.gs、confirm.js）----------
console.log('\n請你確認（Orders.gs、confirm.js）');
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'confirm.js'), 'utf8'), ctx, { filename: 'confirm.js' });
const CF = ctx.SpendConfirm;
// 結構照真實 momo 訂單確認信做的假資料
const momoHtml = (lines) => `<html><body><table><tr><td>親愛的*嘉*先生/小姐 您好: momo已收到您的訂單26121299990000，我們將盡快…</td></tr>
  <tr><td><b>訂單編號：</b></td><td><a href="https://www.momoshop.com.tw/x">26121299990000</a></td></tr>
  <tr><td><b>訂單日期：</b></td><td>2026/12/12 23:05</td></tr>
  <tr><td><b>訂購商品：</b></td></tr><tr><td>${lines.join('<br>')}</td></tr>
  <tr><td>查看完整訂單內容請至<a href="#">會員中心 &gt; 訂單/退換貨</a>。</td></tr></table></body></html>`;
test('momo 訂單信：編號、時間、品項（同一編號出現幾次就是幾件）', () => {
  const tp = '[11112222]【測試牌】三層抽取式衛生紙(120抽x24包)';
  const r = plain(ctx.parseMomoOrder(momoHtml([tp, tp, tp, tp, '[33334444]【測試】濾芯(12入裝)'])));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.orderNo, '26121299990000');
  assert.strictEqual(r.date, '2026-12-12T23:05');
  assert.deepStrictEqual(r.items, [{ name: '【測試牌】三層抽取式衛生紙(120抽x24包)', qty: 4 }, { name: '【測試】濾芯(12入裝)', qty: 1 }]);
  assert.strictEqual(ctx.orderLooksDept(r.items), true);
  assert.strictEqual(ctx.orderLooksDept([{ name: 'x', qty: 2 }]), false);
});
test('momo 訂單信：Gmail 轉成文字的格式也讀得懂；缺欄位會說哪裡不對', () => {
  const txt = '| 訂單編號： | [26121299990000](https://x) |\n| 訂單日期： | 2026/12/05 23:13 |\n| 訂購商品： |\n| [12638823]【測試】濾芯(12入裝) |\n\n| 查看完整訂單內容請至';
  const r = plain(ctx.parseMomoOrder(txt));
  assert.deepStrictEqual([r.ok, r.date, r.items.length, r.items[0].qty], [true, '2026-12-05T23:13', 1, 1]);
  assert.strictEqual(ctx.parseMomoOrder('訂單日期：2026/12/05 23:13').reason, '找不到訂單編號');
});
const ctxn = (id, date, extra) => Object.assign({ id, date, amount: 100, category: '日用', source: 'email', card: '0564', merchant: '', merchantRaw: '', emailMerchant: '', merged: false, confirmed: false, createdAt: 0 }, extra || {});
const orders = {
  momo_1: { shop: 'momo', date: '2026-12-12T23:05', items: [{ name: '【科克蘭】衛生紙', qty: 4 }] },
  momo_2: { shop: 'momo', date: '2026-12-05T23:13', items: [{ name: '【BRITA】濾芯', qty: 1 }] },
};
test('配對訂單：中信店名「富邦ｍｏｍｏ－ＥＣ」（全形）、30 分鐘內', () => {
  const t = ctxn('a', '2026-12-12T23:06', { merchant: '富邦ｍｏｍｏ－ＥＣ', merchantRaw: '富邦ｍｏｍｏ－ＥＣ' });
  assert.strictEqual(CF.matchOrder(t, orders).id, 'momo_1');
  assert.strictEqual(CF.matchOrder(Object.assign({}, t, { date: '2026-12-12T23:40' }), orders), null); // 超過 30 分鐘
  assert.strictEqual(CF.matchOrder(Object.assign({}, t, { merchant: '全聯', merchantRaw: '全聯' }), orders), null); // 不是 momo
});
test('請你確認：買很多件 → 問部門；回答過、已經是福委墊款的不問；一件的不問', () => {
  const now = '2026-12-13T12:00';
  const dept = ctxn('a', '2026-12-12T23:05', { merchant: '富邦ｍｏｍｏ－ＥＣ' });
  const one = ctxn('b', '2026-12-05T23:13', { merchant: '富邦ｍｏｍｏ－ＥＣ' });
  const q = plain(CF.questions([dept, one], orders, now));
  assert.deepStrictEqual(q.map((x) => [x.kind, x.txn.id]), [['dept', 'a']]);
  assert.strictEqual(CF.itemsText(q[0].order), '衛生紙 ×4');
  assert.strictEqual(CF.questions([Object.assign({}, dept, { confirmed: true })], orders, now).length, 0);
  assert.strictEqual(CF.questions([Object.assign({}, dept, { category: '福委墊款' })], orders, now).length, 0);
});
test('請你確認：其他不問；Apple Pay／v10 後用＋記的中信卡超過 2 天沒合併 → 待對帳', () => {
  const now = '2026-12-16T12:00';
  const v10 = CF.MANUAL_MERGE_SINCE + 1000;
  const list = [
    ctxn('o', '2026-12-15T10:00', { category: '其他' }),
    ctxn('ap', '2026-12-13T10:00', { source: 'applepay' }),
    ctxn('apNew', '2026-12-15T10:00', { source: 'applepay' }), // 還沒滿 2 天
    ctxn('apOk', '2026-12-13T10:00', { source: 'applepay', merged: true }),
    ctxn('mn', '2026-12-13T10:00', { source: 'manual', card: '0564', createdAt: v10 }),
    ctxn('mnOld', '2026-12-13T10:00', { source: 'manual', card: '0564', createdAt: v10 - 2 * 86400000 }), // v10 之前記的
    ctxn('cash', '2026-12-13T10:00', { source: 'manual', card: 'cash', createdAt: v10 }), // 現金不會有通知信
  ];
  assert.deepStrictEqual(plain(CF.questions(list, {}, now)).map((x) => [x.kind, x.txn.id]), [['reconcile', 'ap'], ['reconcile', 'mn']]);
});

test('年費提醒（1.11.0）：有「年費」、金額是正的才提醒；按過「已處理」不再出現；退回的年費不提醒', () => {
  const now = '2026-12-19T12:00';
  const list = [
    ctxn('fee', '2026-12-10T12:00', { source: 'statement', card: '0564', merchant: '年費', merchantRaw: '年費', amount: 1800 }),
    ctxn('feeEsun', '2026-12-08T12:00', { source: 'statement', card: 'esun', merchant: '信用卡年費', amount: 2400 }),
    ctxn('back', '2026-12-11T12:00', { source: 'statement', card: '0564', merchant: '年費退回', amount: -1800 }),
    ctxn('done', '2026-12-09T12:00', { source: 'statement', card: 'fubon_card', merchant: '年費', amount: 1200, confirmed: true }),
    ctxn('food', '2026-12-12T12:00', { merchant: '全聯' }),
  ];
  const q = plain(CF.questions(list, null, now));
  assert.deepStrictEqual(q.map((x) => [x.kind, x.txn.id]), [['fee', 'fee'], ['fee', 'feeEsun']]);
  assert.deepStrictEqual(plain(CF.feeBank(list[0])), { name: '中信', tel: '02-2745-8080' });
  assert.strictEqual(CF.feeBank(list[1]).name, '玉山');
  assert.strictEqual(CF.feeBank(list[3]).name, '富邦');
  assert.strictEqual(CF.feeBank(ctxn('c', now, { card: 'cash' })), null); // 卡別不明：不附電話
  // 全形「年費」、只出現在原始店名也算
  assert.strictEqual(CF.isAnnualFee(ctxn('x', now, { merchant: '中信卡', merchantRaw: '中信卡　年費', amount: 300 })), true);
  // 年費優先：就算是 Apple Pay 超過 2 天沒合併，也先問年費
  assert.strictEqual(CF.questions([ctxn('ap', '2026-12-10T12:00', { source: 'applepay', merchant: '年費', amount: 100 })], null, now)[0].kind, 'fee');
});

// ---------- 第二階段：電子發票統編（Invoices.gs）----------
console.log('\n電子發票（Invoices.gs）');
// 結構照真實 momo 發票信；統編、號碼是假的
const invHtml = (buyer) => `<html><body><table><tr><td>GS-00000000</td></tr><tr><td>2026-12-12 23:59:59</td><td>格式:25</td></tr>
  <tr><td>隨機碼：0000</td><td>總計：2,396</td></tr><tr><td>賣方：11111111</td>${buyer}</tr></table>
  <table><tr><td>訂單號碼：26121299990000<br>發票號碼：GS00000000</td></tr>
  <tr><td>銷售額總計：</td><td>$2,282</td></tr><tr><td>總計：</td><td>$2,396</td></tr></table></body></html>`;
const TAX = '12345678';
test('momo 發票：有打統編、沒打統編、買方格式變了', () => {
  const r = plain(ctx.parseMomoInvoice(invHtml(`<td>買方:${TAX}</td>`)));
  assert.deepStrictEqual(r, { ok: true, reason: '', date: '2026-12-12T23:59', total: 2396, buyer: TAX, orderNo: '26121299990000' });
  const none = plain(ctx.parseMomoInvoice(invHtml('')));
  assert.deepStrictEqual([none.ok, none.buyer], [true, '']);
  assert.strictEqual(ctx.parseMomoInvoice(invHtml('<td>買方：某某公司</td>')).ok, false); // 不能當成沒打統編
});
test('發票配刷卡：訂單時間優先；沒有訂單就看金額，兩筆一樣不猜', () => {
  const inv = { date: '2026-12-12T23:59', total: 2396, buyer: TAX, orderNo: '1' };
  const m = (id, date, amount, extra) => Object.assign({ id, date, amount, merchant: '富邦ｍｏｍｏ－ＥＣ', category: '其他' }, extra || {});
  const a = m('a', '2026-12-12T23:05', 2396);
  const b = m('b', '2026-12-11T10:00', 2396);
  assert.strictEqual(ctx.findInvoiceTxn(inv, '2026-12-12T23:05', [b, a], 'momo').id, 'a');
  assert.strictEqual(ctx.findInvoiceTxn(inv, '', [a], 'momo').id, 'a');
  assert.strictEqual(ctx.findInvoiceTxn(inv, '', [a, b], 'momo'), null);
  assert.strictEqual(ctx.findInvoiceTxn(inv, '2026-12-12T23:05', [m('x', '2026-12-12T23:05', 2396, { merchant: '全聯' })], 'momo'), null);
  assert.strictEqual(ctx.findInvoiceTxn(inv, '2026-12-12T23:05', [m('x', '2026-12-12T23:05', 100)], 'momo'), null);
  assert.strictEqual(ctx.findInvoiceTxn(inv, '2026-12-12T23:05', [], 'momo'), null); // 中信信還沒到 → 下一輪再找
});
test('公司統編 → 福委墊款；沒統編、別家統編 → 分類不動、不再問', () => {
  assert.deepStrictEqual(plain(ctx.invoicePatch({ buyer: TAX }, {}, TAX)), { category: B.ADVANCE_CAT, confirmed: true });
  assert.deepStrictEqual(plain(ctx.invoicePatch({ buyer: '' }, {}, TAX)), { confirmed: true });
  assert.deepStrictEqual(plain(ctx.invoicePatch({ buyer: '87654321' }, {}, TAX)), { confirmed: true });
  assert.deepStrictEqual(plain(ctx.invoicePatch({ buyer: '' }, {}, '')), { confirmed: true });
});

console.log('\n玉山推播（EsunPush.gs）');
const PUSH_NOW = '2026-12-19T12:08';
test('「信用卡消費 212元通知」→ 玉山卡 212、收到的時間、店名空白', () => {
  const r = plain(ctx.parseEsunPush({ text: '信用卡消費 212元通知' }, PUSH_NOW));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.txnId, 'p_202612191208_212');
  assert.deepStrictEqual(r.txn, { date: PUSH_NOW, amount: 212, merchant: '', merchantRaw: '', category: '其他', card: 'esun', source: 'push', storeType: '', txnType: '', note: '', merged: false });
});
test('千分位、NT$、通知物件（標題＋內文）都認得', () => {
  assert.strictEqual(ctx.parseEsunPush({ text: '信用卡消費 1,234元通知' }, PUSH_NOW).txn.amount, 1234);
  assert.strictEqual(ctx.parseEsunPush({ text: '信用卡消費NT$95元通知' }, PUSH_NOW).txn.amount, 95);
  assert.strictEqual(ctx.parseEsunPush({ text: { title: '玉山銀行', body: '信用卡消費 212元通知' } }, PUSH_NOW).txn.amount, 212);
});
test('沿用 Apple Pay 捷徑欄位（merchant 放通知內容）也能記，Apple Pay 交易不會被誤認', () => {
  const body = { merchant: '信用卡消費 212元通知', amount: '信用卡消費 212元通知', card: '' };
  assert.strictEqual(ctx.looksLikeEsunPush(body), true);
  assert.strictEqual(ctx.parseEsunPush(body, PUSH_NOW).txn.amount, 212);
  assert.strictEqual(ctx.looksLikeEsunPush({ merchant: '全聯福利中心', amount: 'NT$212', card: '中國信託LINE Pay御璽卡' }), false);
});
test('外幣、小數、退款、看不懂、不是消費通知 → 不記', () => {
  const reason = (t) => ctx.parseEsunPush({ text: t }, PUSH_NOW).reason;
  assert.strictEqual(reason('信用卡消費 USD 20元通知'), '外幣消費，等玉山帳單入帳');
  assert.strictEqual(reason('信用卡消費 20.5元通知'), '金額有小數，可能是外幣，等玉山帳單入帳');
  assert.strictEqual(reason('信用卡消費 212元退款通知'), '退款或取消的通知不記');
  assert.strictEqual(reason('信用卡消費通知'), '看不懂通知裡的金額');
  assert.strictEqual(reason('您的帳單已出帳'), '不是信用卡消費通知');
  assert.strictEqual(reason(''), '沒有通知內容');
  assert.strictEqual(ctx.parseEsunPush({ text: '信用卡消費 212元通知' }, PUSH_NOW).shape, undefined); // 成功不帶 shape
  assert.strictEqual(plain(ctx.parseEsunPush({ text: '信用卡消費 USD 20元通知' }, PUSH_NOW).shape).text.indexOf('20'), -1); // log 不含金額
});
test('補記時間：7 天內可以，未來、太舊、格式錯都不行', () => {
  assert.strictEqual(ctx.parseEsunPush({ text: '信用卡消費 212元通知', date: '2026-12-19T12:05' }, PUSH_NOW).txnId, 'p_202612191205_212');
  assert.strictEqual(ctx.parseEsunPush({ text: '信用卡消費 212元通知', date: '2026-12-19T12:30' }, PUSH_NOW).reason, '補記時間不能是未來');
  assert.strictEqual(ctx.parseEsunPush({ text: '信用卡消費 212元通知', date: '2026-12-01T12:00' }, PUSH_NOW).reason, '補記最多往前 7 天');
  assert.strictEqual(ctx.parseEsunPush({ text: '信用卡消費 212元通知', date: '12/19 12:05' }, PUSH_NOW).reason, '補記時間格式不對');
});
test('寫入前判斷：2 分鐘內重送、用＋記過、都沒有就新增', () => {
  const txn = ctx.parseEsunPush({ text: '信用卡消費 212元通知' }, PUSH_NOW).txn;
  const c = (id, source, date, amount, extra) => Object.assign({ id, source, date, amount, card: 'esun', merged: false }, extra || {});
  assert.deepStrictEqual(plain(ctx.decideEsunPush(txn, [c('p1', 'push', '2026-12-19T12:07', 212)])), { result: 'duplicate', id: 'p1' });
  assert.deepStrictEqual(plain(ctx.decideEsunPush(txn, [c('p1', 'push', '2026-12-19T11:50', 212)])), { result: 'create' }); // 隔 18 分鐘：同金額的另一筆
  assert.deepStrictEqual(plain(ctx.decideEsunPush(txn, [c('m1', 'manual', '2026-12-19T09:00', 212)])), { result: 'manual', id: 'm1' });
  assert.deepStrictEqual(plain(ctx.decideEsunPush(txn, [c('m1', 'manual', '2026-12-19T09:00', 212)], { m1: true })), { result: 'create' }); // 已被別則推播配過
  assert.deepStrictEqual(plain(ctx.decideEsunPush(txn, [c('m1', 'manual', '2026-12-19T09:00', 212, { card: 'cash' })])), { result: 'create' });
  assert.deepStrictEqual(plain(ctx.decideEsunPush(txn, [c('m1', 'manual', '2026-12-17T09:00', 212)])), { result: 'create' }); // 差超過 1 天
});
test('帳單匯入會配到推播記的那筆（同卡、同金額、日期差 1 天內），不會重複', () => {
  const txn = Object.assign({ id: 'p_202612191208_212' }, ctx.parseEsunPush({ text: '信用卡消費 212元通知' }, PUSH_NOW).txn);
  const out = plain(ctx.matchStatementRows([{ id: 's1', date: '2026-12-20', amount: 212, card: 'esun', merchant: '某某餐廳' }], [txn], {}));
  assert.strictEqual(out[0].match, 'p_202612191208_212');
});

// ---------- v14：中信、國泰刷卡通知記帳（BankPush.gs）----------
console.log('\n中信、國泰刷卡通知（BankPush.gs）');
const BP_NOW = '2026-12-19T19:50';
const ctbcText = (d, amt, tail) => `【刷卡通知】您於 ${d} 中信卡消費$${amt}元 ${tail || '(正卡)'}`;
test('中信：刷卡時間用通知裡寫的、卡先記 ctbc、沒有店名', () => {
  const r = plain(ctx.parseBankPush({ action: 'bank_push', text: ctbcText('2026/12/19 18:43', '510') }, BP_NOW));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.kind, 'ctbc');
  assert.strictEqual(r.txnId, 'p_202612191843_510_ctbc');
  assert.deepStrictEqual([r.txn.date, r.txn.amount, r.txn.card, r.txn.source, r.txn.merchant, r.txn.note, r.txn.category], ['2026-12-19T18:43', 510, 'ctbc', 'push', '', '', '其他']);
});
test('中信：附卡記在備註；千分位；全形括號', () => {
  const r = plain(ctx.parseBankPush({ text: ctbcText('2026/12/19 9:05', '1,280', '（附卡）') }, BP_NOW));
  assert.strictEqual(r.ok, true, r.reason);
  assert.deepStrictEqual([r.txn.date, r.txn.amount, r.txn.note], ['2026-12-19T09:05', 1280, '附卡']);
});
test('中信 App 的存款入帳、廣告通知 → 略過，不算失敗', () => {
  const dep = plain(ctx.parseBankPush({ text: '【存款入帳通知】您的帳戶於12/19 10:00有2,000元的臺幣存款入帳通知' }, BP_NOW));
  assert.deepStrictEqual([dep.ok, dep.skip, dep.reason], [false, true, '不是刷卡通知']);
  const ad = plain(ctx.parseBankPush({ text: '☆轉貸來中信，利率最低…' }, BP_NOW));
  assert.strictEqual(ad.skip, true);
  const wallet = plain(ctx.parseBankPush({ text: 'CTBC BANK FamilyMart $40.00' }, BP_NOW));
  assert.strictEqual(wallet.skip, true);
});
test('中信：外幣、退款、未來時間、超過 7 天、日期不對 → 不記', () => {
  const f = (t) => plain(ctx.parseBankPush({ text: t }, BP_NOW)).reason;
  assert.strictEqual(f('【刷卡通知】您於 2026/12/19 18:43 中信卡消費USD$12.50元 (正卡)'), '外幣消費，等中信通知信入帳');
  assert.strictEqual(f('【刷卡通知】您於 2026/12/19 18:43 中信卡消費$12.5元 (正卡)'), '金額有小數，可能是外幣，不記');
  assert.strictEqual(f('【刷卡通知】您於 2026/12/19 18:43 中信卡消費取消$510元'), '退款或取消的通知不記');
  assert.strictEqual(f(ctbcText('2026/12/19 21:00', '40')), '通知裡的時間比現在晚，不記');
  assert.strictEqual(plain(ctx.parseBankPush({ text: ctbcText('2026/12/19 19:55', '40') }, BP_NOW)).ok, true); // 晚 5 分鐘：時鐘誤差，照記
  assert.strictEqual(f(ctbcText('2026/12/11 12:00', '40')), '超過 7 天的通知不記');
  assert.strictEqual(f(ctbcText('2026/02/30 12:00', '40')), '通知裡的日期不對');
});
test('國泰：卡號末四碼、時間、店名（全形 ｍｏｍｏ 轉半形）', () => {
  const r = plain(ctx.parseBankPush({ text: '【刷卡通知】金額NT$11元 卡號末四碼3040於 2026/12/19 16:39在ｍｏｍｏ刷卡，點擊查看消費明細' }, BP_NOW));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.kind, 'cathay');
  assert.strictEqual(r.txnId, 'p_202612191639_11_3040');
  assert.deepStrictEqual([r.txn.date, r.txn.amount, r.txn.card, r.txn.merchant], ['2026-12-19T16:39', 11, '3040', 'momo']);
  assert.ok(!/momo/.test(JSON.stringify(r.shape)), 'log 不記店名');
});
test('國泰：店名是類別（交通／運輸）、後面有廣告字', () => {
  const r = plain(ctx.parseBankPush({ text: '【刷卡通知】金額NT$400元 卡號末四碼3040於 2026/12/18 13:01在交通／運輸 刷卡。立即以點數即時折抵，最高可折抵消費金額100%' }, BP_NOW));
  assert.strictEqual(r.ok, true, r.reason);
  assert.deepStrictEqual([r.txn.date, r.txn.amount, r.txn.merchant], ['2026-12-18T13:01', 400, '交通/運輸']);
});
test('國泰：外幣不記', () => {
  const r = plain(ctx.parseBankPush({ text: '【刷卡通知】金額USD12.50元 卡號末四碼3040於 2026/12/19 16:39在AMAZON刷卡' }, BP_NOW));
  assert.strictEqual(r.reason, '外幣消費，等國泰帳單');
});
test('沿用 Apple Pay 捷徑的欄位送來（通知放在 merchant）也認得；玉山的交給 EsunPush', () => {
  assert.strictEqual(ctx.looksLikeBankPush({ merchant: ctbcText('2026/12/19 18:43', '510'), amount: '', card: '' }), true);
  assert.strictEqual(ctx.looksLikeBankPush({ merchant: '【存款入帳通知】…' }), true); // 會走通知記帳 → 略過，不會被當成 Apple Pay
  assert.strictEqual(ctx.looksLikeBankPush({ merchant: '全家便利商店', amount: '40', card: 'LINE Pay 0564' }), false);
  assert.strictEqual(ctx.pushKind(ctx.bankPushText_({ text: '信用卡消費 212元通知' })), 'esun');
  assert.strictEqual(plain(ctx.parseBankPush({ merchant: ctbcText('2026/12/19 18:43', '510') }, BP_NOW)).ok, true);
});
const bpTxn = (o) => Object.assign({ id: 'x', date: '2026-12-19T19:45', amount: 40, card: '0564', source: 'applepay', merged: false }, o);
test('中信通知：Apple Pay 已經記了（中信任一張卡、10 分鐘內）→ 不新增', () => {
  const t = plain(ctx.parseBankPush({ text: ctbcText('2026/12/19 19:45', '40') }, BP_NOW)).txn;
  assert.deepStrictEqual(plain(ctx.decideBankPush(t, [bpTxn({ id: 'a1', date: '2026-12-19T19:46' })])), { result: 'applepay', id: 'a1' });
  assert.deepStrictEqual(plain(ctx.decideBankPush(t, [bpTxn({ id: 'a2', card: '3638', merged: true })])), { result: 'applepay', id: 'a2' }); // 已經併過通知信也算
  assert.strictEqual(ctx.decideBankPush(t, [bpTxn({ id: 'a3', date: '2026-12-19T19:30' })]).result, 'create'); // 差 15 分鐘
  assert.strictEqual(ctx.decideBankPush(t, [bpTxn({ id: 'a4', card: 'esun' })]).result, 'create'); // 不同銀行
  assert.strictEqual(ctx.decideBankPush(t, [bpTxn({ id: 'a5' })], { a5: true }).result, 'create'); // 已經被別則通知配過
});
test('中信通知：通知信已經記了、或用＋記過（1 天內）→ 不新增', () => {
  const t = plain(ctx.parseBankPush({ text: ctbcText('2026/12/18 19:41', '105') }, BP_NOW)).txn;
  assert.deepStrictEqual(plain(ctx.decideBankPush(t, [bpTxn({ id: 'e1', source: 'email', date: '2026-12-18T19:41', amount: 105 })])), { result: 'email', id: 'e1' });
  assert.deepStrictEqual(plain(ctx.decideBankPush(t, [bpTxn({ id: 'm1', source: 'manual', date: '2026-12-18T12:00', amount: 105 })])), { result: 'manual', id: 'm1' });
  assert.strictEqual(ctx.decideBankPush(t, [bpTxn({ id: 'm2', source: 'manual', date: '2026-12-16T12:00', amount: 105 })]).result, 'create');
});
test('國泰通知：只對國泰 3040 的 Apple Pay', () => {
  const t = plain(ctx.parseBankPush({ text: '【刷卡通知】金額NT$11元 卡號末四碼3040於 2026/12/19 16:39在momo刷卡' }, BP_NOW)).txn;
  assert.strictEqual(ctx.decideBankPush(t, [bpTxn({ id: 'a1', date: '2026-12-19T16:40', amount: 11 })]).result, 'create'); // 0564 不是國泰
  assert.strictEqual(ctx.decideBankPush(t, [bpTxn({ id: 'a2', date: '2026-12-19T16:40', amount: 11, card: '3040' })]).result, 'applepay');
  assert.strictEqual(cardFromName('國泰世華 CUBE卡'), '3040');
});
test('Apple Pay 比中信通知晚到 → 併進通知記的那筆（改成 Apple Pay 的店名、卡別）', () => {
  const push = bpTxn({ id: 'p_202612191945_40_ctbc', source: 'push', card: 'ctbc', merchant: '', category: '其他' });
  const ap = { date: '2026-12-19T19:46', amount: 40, card: '0564', merchant: 'FamilyMart' };
  assert.strictEqual(ctx.findPushForApplePay(ap, [push]).id, push.id);
  assert.strictEqual(ctx.findPushForApplePay(Object.assign({}, ap, { card: 'unknown' }), [push]), null);
  assert.strictEqual(ctx.findPushForApplePay(Object.assign({}, ap, { amount: 41 }), [push]), null);
  assert.deepStrictEqual(plain(ctx.mergePatchPushToApplePay(push, ap, '餐飲')),
    { merchant: 'FamilyMart', merchantRaw: 'FamilyMart', card: '0564', source: 'applepay', pushMerchant: '', category: '餐飲' });
  const edited = plain(ctx.mergePatchPushToApplePay(Object.assign({}, push, { category: '日用' }), ap, '餐飲'));
  assert.strictEqual(edited.category, undefined, 'Charlie 改過的分類不蓋掉');
});
test('隔天中信通知信 → 補進通知記的那筆（店名、卡別），改過的店名、分類不蓋掉', () => {
  const push = bpTxn({ id: 'p_202612191843_510_ctbc', source: 'push', card: 'ctbc', date: '2026-12-19T18:43', amount: 510, merchant: '', category: '其他' });
  const row = { date: '2026-12-19T18:43', amount: 510, last4: '0564', merchant: '鼎泰豐', storeType: '餐廳', txnType: '一般' };
  assert.strictEqual(findMergeCandidate({ date: row.date, amount: row.amount, card: 'ctbc' }, [push], 'push', 10).id, push.id);
  assert.deepStrictEqual(plain(ctx.mergePatchForPush(push, row, 'msg1', '餐飲')),
    { card: '0564', storeType: '餐廳', txnType: '一般', emailMsgId: 'msg1', emailMerchant: '鼎泰豐', merged: true, merchant: '鼎泰豐', merchantRaw: '鼎泰豐', category: '餐飲' });
  const kept = plain(ctx.mergePatchForPush(Object.assign({}, push, { merchant: '跟同事聚餐', category: '日用' }), row, 'msg1', '餐飲'));
  assert.strictEqual(kept.merchant, undefined);
  assert.strictEqual(kept.category, undefined);
});
test('帳單：還沒等到通知信的中信通知（卡 ctbc）也算同一筆，不會重複加', () => {
  const out = plain(matchStatementRows([{ id: 'r1', date: '2026-12-19', amount: 510, card: '0564' }],
    [{ id: 'p1', date: '2026-12-19T18:43', amount: 510, card: 'ctbc', source: 'push' }], {}));
  assert.strictEqual(out[0].match, 'p1');
  const esun = plain(matchStatementRows([{ id: 'r2', date: '2026-12-19', amount: 510, card: 'esun' }],
    [{ id: 'p1', date: '2026-12-19T18:43', amount: 510, card: 'ctbc', source: 'push' }], {}));
  assert.strictEqual(esun[0].match, null, '別家銀行不算');
});
test('待對帳：中信通知超過 2 天沒對上才問；玉山、國泰的不問；國泰 Apple Pay 不問', () => {
  const now = '2026-12-22T12:00';
  assert.strictEqual(CF.needsReconcile({ source: 'push', card: 'ctbc', date: '2026-12-19T18:43', merged: false }, now), true);
  assert.strictEqual(CF.needsReconcile({ source: 'push', card: 'ctbc', date: '2026-12-19T18:43', merged: true }, now), false);
  assert.strictEqual(CF.needsReconcile({ source: 'push', card: 'ctbc', date: '2026-12-21T18:43', merged: false }, now), false);
  assert.strictEqual(CF.needsReconcile({ source: 'push', card: 'esun', date: '2026-12-19T12:08', merged: false }, now), false);
  assert.strictEqual(CF.needsReconcile({ source: 'push', card: '3040', date: '2026-12-19T16:39', merged: false }, now), false);
  assert.strictEqual(CF.needsReconcile({ source: 'applepay', card: '3040', date: '2026-12-19T16:39', merged: false }, now), false);
  assert.strictEqual(CF.needsReconcile({ source: 'applepay', card: '0564', date: '2026-12-19T16:39', merged: false }, now), true);
  assert.strictEqual(CF.needsReconcile({ source: 'applepay', card: 'unknown', date: '2026-12-19T16:39', merged: false }, now), true);
});

// ---------- 捷運即時記帳（v18）：用假的 Firebase、Gmail 跑整條流程 ----------
console.log('Metro');
function metroWorld(txns, keywords) {
  const db = { users: { U: { txns: txns || {}, meta: {} } } };
  const parts = (p) => p.split('/').filter(Boolean);
  const get = (p) => parts(p).reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), db);
  const set = (p, v) => {
    const ks = parts(p); const last = ks.pop();
    const o = ks.reduce((x, k) => (x[k] = x[k] || {}), db);
    if (v === null) delete o[last]; else o[last] = JSON.parse(JSON.stringify(v));
  };
  const w = vm.createContext({
    console: { log() {}, warn() {}, error(m) { throw new Error(m); } },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'T'.repeat(32) }) },
    ContentService: { createTextOutput: (t) => ({ t, setMimeType() { return this; } }), MimeType: {} },
    Utilities: { formatDate: () => String(++w.n) }, n: 0,
  });
  for (const f of ['Config.gs', 'Parser.gs', 'SenderCheck.gs', 'Classify.gs', 'ApplePay.gs', 'Merge.gs', 'Recurring.gs', 'Statement.gs', 'EsunPush.gs', 'BankPush.gs', 'Metro.gs', 'GmailImport.gs', 'Backfill.gs', 'CathayMail.gs', 'WebApp.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', f), 'utf8'), w, { filename: f });
  }
  if (keywords) w.DEFAULT_KEYWORDS = keywords;
  Object.assign(w, {
    getSettings_: () => ({ uid: 'U' }), loadUserRules_: () => [], taipeiNow_: () => w.now,
    fbGet_: (p) => (get(p) === undefined ? null : JSON.parse(JSON.stringify(get(p)))),
    fbExists_: (p) => get(p) !== undefined,
    fbPut_: set, fbPatch_: (base, u) => Object.keys(u).forEach((k) => set(`${base}/${k}`, u[k])),
    fbTxnsBetween_: (uid, a, b) => Object.entries(get('users/U/txns') || {}).filter(([, t]) => t.date >= a && t.date <= b).map(([id, t]) => ({ id, ...t })),
    verifyCtbcSender: () => ({ ok: true }), addLabel_() {}, extractHtml_: () => w.html,
    Gmail: { Users: { Messages: { get: () => ({ payload: { headers: [] } }) } } },
  });
  const post = (now, body) => { w.now = now; return w.doPost({ postData: { contents: JSON.stringify({ token: 'T'.repeat(32), ...body }) } }).t; };
  return {
    db: db.users.U,
    tap: (now, amount) => post(now, { merchant: '', amount, card: '中國信託LINE Pay御璽卡' }),
    shop: (now, merchant, amount) => post(now, { merchant, amount, card: '中國信託LINE Pay御璽卡' }),
    push: (now, n) => post(now, { text: `【刷卡通知】您於 ${now.slice(0, 10).replace(/-/g, '/')} ${now.slice(11)} 中信卡消費$${n}元 (正卡)` }),
    pay: (now, merchant, amount, card) => post(now, { merchant, amount, card }),
    cathayPush: (now, n, m) => post(now, { text: `【刷卡通知】金額NT$${n}元 卡號末四碼3040於 ${now.slice(0, 10).replace(/-/g, '/')} ${now.slice(11)}在${m}刷卡，點擊查看消費明細` }),
    cathayMail: (html, dryRun) => { w.html = html; w.Gmail.Users.Messages.list = () => ({ messages: [{ id: 'cm1' }] }); return plain(w.importCathay_({ dryRun })); },
    esun: (now, n) => post(now, { text: `信用卡消費 ${n}元通知` }),
    statement: (rows, dryRun, bank) => JSON.parse(post('2026-12-31T12:00', { action: 'statement', bank: bank || 'ctbc', month: '2026-12', rows, dryRun })),
    email: (id, rows) => {
      w.html = mail(rows.map(([d, n, m, ty]) => ['LINE Pay信用卡<br>(正卡)', '0564', d.slice(0, 10).replace(/-/g, '/') + '<br>' + d.slice(11), ` $${n} 元 `, m, ty || '交通汽修/停車<br>實體卡交易']));
      w.processMessage_(id, { uid: 'U', labelIds: {}, userRules: [], unknownTypes: {}, dryRun: false, stats: { rows: 0, existed: 0, merged: 0, imported: 0, byCategory: {}, classifiedBy: {} } });
    },
    call: (now, body) => JSON.parse(post(now, body)),
    list: () => Object.values(db.users.U.txns),
    sum: () => Object.values(db.users.U.txns).reduce((s, t) => s + t.amount, 0),
  };
}
const MRT = '臺北大眾捷運股份有限公';
test('捷運：進站沒金額、出站有金額 → 出站當下就記', () => {
  const w = metroWorld();
  assert.strictEqual(w.tap('2026-12-24T08:28', ''), '已感應，等中信通知記帳');
  assert.strictEqual(w.tap('2026-12-24T08:50', 'NT$30.00'), '已記帳：台北捷運 30 元');
  const [t] = w.list();
  assert.deepStrictEqual([w.list().length, t.merchant, t.category, t.date, t.amount, t.card, t.source], [1, '台北捷運', '交通', '2026-12-24T08:50', 30, '0564', 'applepay']);
});
test('捷運：進站、出站都有金額 → 一趟只記一次，用出站的金額；下一趟另外記', () => {
  const w = metroWorld();
  w.tap('2026-12-24T08:28', 'NT$20'); w.tap('2026-12-24T08:50', 'NT$30');
  assert.deepStrictEqual(w.list().map((t) => [t.date, t.amount]), [['2026-12-24T08:50', 30]]);
  w.tap('2026-12-24T09:30', 'NT$20'); w.tap('2026-12-24T09:50', 'NT$25');
  assert.deepStrictEqual([w.list().length, w.sum()], [2, 55]);
});
test('捷運：兩次都沒金額 → 不記；隔天通知信照舊記一筆', () => {
  const w = metroWorld();
  w.tap('2026-12-24T08:28', ''); w.tap('2026-12-24T08:50', '');
  assert.strictEqual(w.list().length, 0);
  w.email('m', [['2026-12-25T02:12', 30, MRT]]);
  assert.deepStrictEqual([w.list().length, w.sum(), w.list()[0].category !== undefined], [1, 30, true]);
});
test('捷運：隔天中信合成一筆、金額一樣 → 不新增；同一封信重跑也不變', () => {
  const w = metroWorld();
  w.tap('2026-12-24T08:28', ''); w.tap('2026-12-24T08:50', '30'); w.tap('2026-12-25T00:10', ''); w.tap('2026-12-25T00:30', '30');
  w.tap('2026-12-25T08:00', ''); w.tap('2026-12-25T08:20', '25'); // 隔天早上的車資不能被配走
  for (let i = 0; i < 2; i++) w.email('m', [['2026-12-25T02:12', 60, MRT]]);
  assert.deepStrictEqual([w.list().length, w.sum()], [3, 85]);
  assert.deepStrictEqual(w.list().map((t) => t.merged), [true, true, false]);
});
test('捷運：金額不同 → 以中信為準，只補差額（多退少補）', () => {
  for (const bank of [60, 20]) {
    const w = metroWorld();
    w.tap('2026-12-24T08:28', ''); w.tap('2026-12-24T08:50', '30');
    w.email('m', [['2026-12-25T02:12', bank, MRT]]);
    assert.deepStrictEqual([w.list().length, w.sum()], [2, bank]);
    assert.match(w.list()[1].note, new RegExp(`中信入帳 ${bank} 元，當下記了 30 元`));
  }
});
test('捷運：凌晨刷卡通知也不重複（金額一樣、不一樣都是）', () => {
  const same = metroWorld();
  same.tap('2026-12-24T08:28', ''); same.tap('2026-12-24T08:50', '30');
  assert.match(same.push('2026-12-25T02:12', 30), /捷運車資出站時已經記了/);
  same.email('m', [['2026-12-25T02:12', 30, MRT]]);
  assert.deepStrictEqual([same.list().length, same.sum()], [1, 30]);
  const diff = metroWorld();
  diff.tap('2026-12-24T08:28', ''); diff.tap('2026-12-24T08:50', '30');
  diff.push('2026-12-25T02:12', 60);
  diff.email('m', [['2026-12-25T02:12', 60, MRT]]);
  assert.strictEqual(diff.sum(), 60);
});
test('捷運：帳單匯入不重複；通知信沒來就用帳單核對', () => {
  const rows = [{ date: '2026-12-25', amount: 60, merchant: MRT + ' A', card: '0564' }];
  const w = metroWorld();
  w.tap('2026-12-24T08:50', '30'); w.tap('2026-12-24T18:50', '30');
  w.email('m', [['2026-12-25T02:12', 60, MRT]]);
  let r = w.statement(rows);
  assert.deepStrictEqual([r.ok, r.rows[0].status, w.sum()], [true, 'matched', 60], JSON.stringify(r));
  const n = metroWorld();
  n.tap('2026-12-24T08:50', '30'); n.tap('2026-12-24T18:50', '30');
  r = n.statement(rows); assert.strictEqual(r.ok, true);
  assert.deepStrictEqual([n.list().length, n.sum()], [2, 60]);
  n.statement(rows);
  assert.strictEqual(n.sum(), 60);
});
test('捷運：沒有店名但其實是買東西 → 不重複，店名改成銀行的', () => {
  const a = metroWorld(); // 刷卡通知先到
  a.push('2026-12-24T08:50', 85); a.tap('2026-12-24T08:51', '85');
  assert.strictEqual(a.list().length, 1);
  const b = metroWorld(); // 感應先到
  b.tap('2026-12-24T08:50', '85'); b.push('2026-12-24T08:51', 85);
  b.email('m', [['2026-12-24T08:51', 85, '測試早餐店', '餐飲美食<br>實體卡交易']]);
  assert.deepStrictEqual([b.list().length, b.list()[0].merchant, b.list()[0].category, b.list()[0].transit], [1, '測試早餐店', '餐飲', undefined]);
});
test('捷運：一般有店名的 Apple Pay 不受影響', () => {
  const w = metroWorld();
  assert.strictEqual(w.shop('2026-12-24T08:50', '測試店', 'NT$85'), '已記帳');
  w.push('2026-12-24T08:50', 85); w.email('m', [['2026-12-24T08:50', 85, '測試店公司', '餐飲美食<br>實體卡交易']]);
  assert.deepStrictEqual([w.list().length, w.list()[0].merchant, w.list()[0].merged], [1, '測試店', true]);
});

// ---------- v19：店名、分類補齊 ----------
console.log('Names v19');
const KW = { '餐飲': ['統一超商'], '日用': ['小北百貨'], '購物': ['百貨'], '交通': ['捷運'], '數位／訂閱': ['ANTHROPIC'] };
test('凌晨 2 點多的中信扣款沒有店名 → 當下就記「台北捷運・交通」；隔天通知信確認後拿掉記號', () => {
  const w = metroWorld(null, KW);
  assert.strictEqual(w.push('2026-12-24T02:12', 140), '已記帳：台北捷運 140 元');
  assert.deepStrictEqual([w.list()[0].merchant, w.list()[0].category, w.list()[0].metroGuess], ['台北捷運', '交通', true]);
  w.email('m', [['2026-12-24T02:12', 140, MRT]]);
  const t = w.list()[0];
  assert.deepStrictEqual([w.list().length, t.merchant, t.category, t.card, t.merged, t.metroGuess], [1, '台北捷運', '交通', '0564', true, undefined]);
});
test('猜錯了：隔天通知信不是捷運 → 店名、分類改成銀行的', () => {
  const w = metroWorld(null, KW);
  w.push('2026-12-24T02:40', 85);
  w.email('m', [['2026-12-24T02:40', 85, '統一超商測試店', '生活繳費/外送/電商<br>行動支付']]);
  assert.deepStrictEqual([w.list().length, w.list()[0].merchant, w.list()[0].category], [1, '統一超商測試店', '餐飲']);
  const x = metroWorld(null, KW);
  x.push('2026-12-24T02:40', 85);
  x.email('m', [['2026-12-24T02:40', 85, '看不出來的店', '生活繳費/外送/電商<br>行動支付']]);
  assert.strictEqual(x.list()[0].category, '其他');
});
test('猜捷運只限凌晨 2 點；Charlie 改過的店名、分類不蓋掉', () => {
  const w = metroWorld(null, KW);
  w.push('2026-12-24T01:59', 30); w.push('2026-12-24T03:00', 31);
  assert.ok(w.list().every((t) => t.merchant === '' && t.category === '其他' && !t.metroGuess));
  const e = metroWorld(null, KW);
  e.push('2026-12-24T02:12', 140);
  Object.assign(e.list()[0], { merchant: '宵夜', category: '餐飲' });
  e.email('m', [['2026-12-24T02:12', 140, MRT]]);
  assert.deepStrictEqual([e.list()[0].merchant, e.list()[0].category, e.list()[0].metroGuess], ['宵夜', '餐飲', undefined]);
});
test('猜的捷運跟出站當下記的車資金額不同 → 照舊核對，不會多算', () => {
  const w = metroWorld(null, KW);
  w.tap('2026-12-24T08:28', ''); w.tap('2026-12-24T08:50', '30');
  w.push('2026-12-25T02:12', 60);
  w.email('m', [['2026-12-25T02:12', 60, MRT]]);
  assert.strictEqual(w.sum(), 60);
});
test('Apple Pay 只有英文店名、銀行寫了中文店名 → 店名、分類用銀行的', () => {
  const w = metroWorld(null, KW);
  w.shop('2026-12-22T17:16', 'Show Ba', 'NT$99'); w.shop('2026-12-24T15:19', 'President', 'NT$2');
  w.email('m', [['2026-12-22T17:16', 99, '小北百貨－測試店', '居家/修繕/3C家電<br>行動支付'], ['2026-12-24T15:19', 2, '統一超商－測試', '生活繳費/外送/電商<br>行動支付']]);
  assert.deepStrictEqual(w.list().map((t) => [t.merchant, t.merchantRaw, t.category]), [['小北百貨－測試店', 'Show Ba', '日用'], ['統一超商－測試', 'President', '餐飲']]);
});
test('銀行店名看不出來（遮住、暫無商店資訊、LINE Pay）→ 保留 Apple Pay 的；改過的店名、分類不動', () => {
  for (const n of ['暫無商店資訊', '連支＊餐廳', 'ＬＩＮＥ　Ｐａｙ', '', '安心食品服務股份有限公']) assert.strictEqual(ctx.preferBankName('Cashbox', n), false, n);
  const w = metroWorld(null, KW);
  w.shop('2026-12-22T17:16', 'Show Ba', 'NT$99');
  Object.assign(w.list()[0], { merchant: '買拖把', category: '特殊' });
  w.email('m', [['2026-12-22T17:16', 99, '小北百貨－測試店', '居家/修繕/3C家電<br>行動支付']]);
  assert.deepStrictEqual([w.list()[0].merchant, w.list()[0].category], ['買拖把', '特殊']);
  // 自訂規則是照 Apple Pay 店名設的 → 比銀行店名的關鍵字優先
  assert.strictEqual(ctx.classifyMerged('Show Ba', '小北百貨－測試店', '', [{ keyword: 'Show Ba', category: '購物' }], KW).category, '購物');
});
test('玉山通知「店名待補」→ 帳單匯入時補店名、分類；試跑不寫；改過的不動；不會多一筆', () => {
  const w = metroWorld(null, KW);
  w.esun('2026-12-22T00:54', 348); w.esun('2026-12-22T13:33', 355);
  w.list()[1].merchant = '我自己寫的';
  const rows = [{ date: '2026-12-22', amount: 348, merchant: 'ANTHROPIC' }, { date: '2026-12-22', amount: 355, merchant: 'ANTHROPIC' }];
  w.statement(rows, true, 'esun');
  assert.strictEqual(w.list()[0].merchant, '');
  const r = w.statement(rows, false, 'esun');
  assert.deepStrictEqual(r.rows.map((x) => x.status), ['matched', 'matched'], JSON.stringify(r));
  assert.deepStrictEqual(w.list().map((t) => [t.merchant, t.category, t.source]), [['ANTHROPIC', '數位／訂閱', 'push'], ['我自己寫的', '其他', 'push']]);
  assert.strictEqual(w.sum(), 703);
});

console.log('自動分類加強（v20）');
test('全形店名認得出來：富邦ｍｏｍｏ－ＥＣ → 購物', () => {
  const kw = { '購物': ['MOMO'], '餐飲': ['EGG BUN'] };
  assert.strictEqual(classifyTxn('富邦ｍｏｍｏ－ＥＣ', '', [], kw).category, '購物');
  assert.strictEqual(classifyTxn('ＥＧＧ　ＢＵＮ　測試', '', [], kw).category, '餐飲');
  assert.strictEqual(classifyTxn('富邦momo', '', [{ keyword: '富邦ｍｏｍｏ', category: '日用' }], kw).category, '日用');
});
test('銀行類型：休閒娛樂 → 娛樂、醫療美容 → 醫療；店名關鍵字優先', () => {
  assert.strictEqual(classifyTxn('暫無商店資訊', '休閒/娛樂/繳費', [], {}).category, '娛樂');
  assert.strictEqual(classifyTxn('某某', '醫療美容/繳費', [], {}).category, '醫療');
  assert.strictEqual(classifyTxn('測試休息站停車', '休閒/娛樂/繳費', [], { '停車／監理': ['停車'] }).category, '停車／監理');
  assert.strictEqual(classifyTxn('ＬＩＮＥ　Ｐａｙ', '', [], {}).category, '其他');
});
test('自己選的分類（catManual）不會被蓋掉，選「其他」也一樣', () => {
  const row = { merchant: '暫無商店資訊', storeType: '休閒/娛樂/繳費', txnType: '行動支付', last4: '0564' };
  for (const [cat, manual, want] of [['其他', true, undefined], ['其他', false, '娛樂'], ['購物', true, undefined]]) {
    const t = { merchant: 'Cashbox', merchantRaw: 'Cashbox', category: cat, catManual: manual };
    const p = Object.assign({}, t, { merchant: '', merchantRaw: '' });
    assert.strictEqual(mergePatchForApplePay(t, row, 'm', '娛樂').category, want);
    assert.strictEqual(ctx.mergePatchForPush(p, row, 'm', '娛樂').category, want);
    assert.strictEqual(ctx.mergePatchPushToApplePay(p, t, '娛樂').category, want);
    assert.strictEqual(mergePatchForEmail(t, t, '娛樂').category, want);
  }
  const guess = { merchant: '台北捷運', category: '交通', metroGuess: true, catManual: true };
  assert.strictEqual('category' in ctx.mergePatchForPush(guess, row, 'm', '娛樂'), false);
  assert.strictEqual('category' in ctx.notMetroPatch({ transit: true, catManual: true }, row, '娛樂'), false);
});
test('App 和 Apps Script 的分類清單一致（福委墊款只在 App）', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const ids = [...html.split('const CATEGORIES = [')[1].split('];')[0].matchAll(/id: '([^']+)'/g)].map((m) => m[1]).filter((x) => x !== '福委墊款');
  assert.deepStrictEqual(ids, plain(vm.runInContext('CATEGORY_LIST', ctx)));
});

console.log('國外交易服務費（v21）');
test('刷卡通知 348＋帳單 353（含服務費 5）→ 同一筆，不重複，金額改成 353；重送不變', () => {
  const w = metroWorld(null, KW);
  for (const [d, n] of [['2026-12-21T16:36', 348], ['2026-12-22T00:54', 348], ['2026-12-22T01:19', 360], ['2026-12-22T13:33', 355], ['2026-12-20T12:46', 690]]) w.esun(d, n);
  const rows = [['2026-12-21', 353, 5], ['2026-12-21', 353, 5], ['2026-12-21', 365, 5], ['2026-12-21', 360, 5], ['2026-12-20', 700, 10]].map(([date, amount, fee]) => ({ date, amount, merchant: 'ANTHROPIC', fee }));
  const dry = w.statement(rows, true, 'esun');
  assert.deepStrictEqual(dry.rows.map((r) => r.status), Array(5).fill('matched'), JSON.stringify(dry));
  assert.strictEqual(w.sum(), 2101);
  w.statement(rows, false, 'esun'); w.statement(rows, false, 'esun');
  assert.deepStrictEqual([w.list().length, w.sum()], [5, 2131]);
  assert.deepStrictEqual(w.list().map((t) => t.amount).sort(), [353, 353, 360, 365, 700]);
  assert.ok(w.list().every((t) => t.merchant === 'ANTHROPIC' && t.category === '數位／訂閱'));
});
test('自己已經記了含服務費的總額 → 也配得到，金額不動；真的沒記過的照樣新增', () => {
  const rows = [{ id: 'r1', date: '2026-12-21', amount: 353, fee: 5, card: 'esun' }];
  const t = { id: 'm1', date: '2026-12-21T12:00', amount: 353, card: 'esun', source: 'manual' };
  assert.strictEqual(plain(matchStatementRows(rows, [t]))[0].match, 'm1');
  assert.deepStrictEqual(plain(ctx.statementFeePatch(t, rows[0])), {});
  assert.strictEqual(plain(matchStatementRows(rows, []))[0].match, null);
});
test('服務費格式不對 → 整份不收；沒帶服務費的舊格式照舊', () => {
  const p = (fee) => parseStatementPayload({ bank: 'esun', month: '2026-12', rows: [Object.assign({ date: '2026-12-21', amount: 353, merchant: 'X' }, fee === undefined ? {} : { fee })] });
  assert.deepStrictEqual([p(-1).ok, p(353).ok, p('5').ok, p(5).ok, p().ok], [false, false, false, true, true]);
  assert.strictEqual(p(5).rows[0].id, p().rows[0].id);
});

console.log('用收據補店名（v21）');
const UBER = '<table><tr><td>2026 年 12 月 27 日 下午 12:26</td></tr><tr><td>測試，感謝您的訂單<br>以下是您在測試吐司 一店訂購的電子明細。</td></tr><tr><td>總計</td><td>$216.00</td></tr><tr><td>$75.00</td><td>已使用優惠</td></tr><tr><td>Mastercard &#8226;&#8226;&#8226;&#8226;9999</td><td>$216.00</td></tr></table>';
const GPLAY = 'Google Play\n你訂閱的項目已續訂\n訂單日期： 2026年12月28日 晚上9:03:47 [GMT+8]\n商品 價格\n\nYouTube Premium 家庭 (YouTube) 每月 $479.00\n\n自動續訂\n\n總計: 每月 $479.00\n(內含加值稅 $23.00)\n付款方式：\nMastercard-9999\n';
const pushTxn = (o) => Object.assign({ id: 'p1', source: 'push', card: 'esun', date: '2026-12-27T12:26', amount: 216, merchant: '', merchantRaw: '', category: '其他' }, o);
test('Uber Eats、Google Play 收據讀得出時間、金額、店名、卡', () => {
  assert.deepStrictEqual(plain(ctx.parseReceipt('ubereats', UBER)), { ok: true, shop: 'ubereats', date: '2026-12-27T12:26', amount: 216, name: 'Uber Eats 測試吐司 一店', last4: '9999', renewal: false });
  assert.deepStrictEqual(plain(ctx.parseReceipt('googleplay', GPLAY)), { ok: true, shop: 'googleplay', date: '2026-12-28T21:03', amount: 479, name: 'Google Play YouTube Premium 家庭 (YouTube)', last4: '9999', renewal: true });
  const en = ctx.parseReceipt('ubereats', "Sep 28, 2026 12:54 PM Sep 28, 2026 , 12:54 PM Thanks for ordering Here's your receipt for 測試吐司. Total NT$297.00 To view Mastercard ••••9999 NT$297.00");
  assert.deepStrictEqual([en.date, en.amount, en.name, en.last4], ['2026-09-28T12:54', 297, 'Uber Eats 測試吐司', '9999']);
});
test('Google One 年費收據（$650.00/年、PayPal 付款）讀得出來', () => {
  const r = ctx.parseReceipt('googleplay', '訂單日期： 2027年4月30日 上午10:49:09 [GMT+8]\n商品 價格\n100 GB (Google One) (開發人員：Google LLC) $650.00/年\n自動續訂\n總計: $650.00/年\n付款方式：\nPayPal：test@example.com');
  assert.deepStrictEqual([r.date, r.amount, r.name, r.last4], ['2027-04-30T10:49', 650, 'Google Play 100 GB (Google One) (開發人員：Google LLC)', '']);
});
test('收據：乘車、外幣、有小數、缺時間 → 不補', () => {
  assert.strictEqual(ctx.parseReceipt('ubereats', '2026 年 12 月 27 日 下午 12:26 感謝您搭乘 總計 $216.00').ok, false);
  assert.strictEqual(ctx.parseReceipt('ubereats', UBER.replace(/\$216\.00/g, 'US$216.00')).ok, false);
  assert.strictEqual(ctx.parseReceipt('ubereats', UBER.replace(/216\.00/g, '216.50')).ok, false);
  assert.strictEqual(ctx.parseReceipt('ubereats', UBER.replace('下午 12:26', '')).ok, false);
});
test('收據配對：剛好一筆才補；金額、時間、卡不合或兩筆以上都不猜', () => {
  const r = ctx.parseReceipt('ubereats', UBER);
  const hit = (...t) => { const x = ctx.findReceiptTxn(r, t, {}); return x && x.id; };
  assert.strictEqual(hit(pushTxn()), 'p1');
  assert.strictEqual(hit(pushTxn({ amount: 215 })), null);
  assert.strictEqual(hit(pushTxn({ date: '2026-12-27T12:47' })), null);
  assert.strictEqual(hit(pushTxn(), pushTxn({ id: 'p2', date: '2026-12-27T12:30' })), null);
  assert.strictEqual(hit(pushTxn({ card: '0564' })), null);
  assert.strictEqual(ctx.findReceiptTxn(Object.assign({}, r, { last4: '0564' }), [pushTxn()], {}), null);
  assert.strictEqual(ctx.findReceiptTxn(Object.assign({}, r, { last4: '0564' }), [pushTxn({ card: '0564', source: 'email', merchant: 'LINE Pay' })], {}).id, 'p1');
});
test('收據配對：自己選過分類、已有店名、發布前的舊帳都不動', () => {
  const r = ctx.parseReceipt('ubereats', UBER);
  for (const o of [{ catManual: true }, { category: '交際費' }, { merchant: '我自己寫的' }, { source: 'manual' }]) assert.strictEqual(ctx.findReceiptTxn(r, [pushTxn(o)], {}), null);
  const old = ctx.parseReceipt('ubereats', UBER.replace('12 月 27', '12 月 25'));
  assert.strictEqual(ctx.findReceiptTxn(old, [pushTxn({ date: '2026-12-25T12:26' })], {}), null);
});
test('續訂收據可以配到剛好早一天的通知；一般收據不行', () => {
  const g = ctx.parseReceipt('googleplay', GPLAY);
  const t = pushTxn({ amount: 479, date: '2026-12-27T21:03' });
  assert.strictEqual(ctx.findReceiptTxn(g, [t], {}).id, 'p1');
  assert.strictEqual(ctx.findReceiptTxn(Object.assign({}, g, { renewal: false }), [t], {}), null);
  assert.strictEqual(ctx.findReceiptTxn(g, [pushTxn({ amount: 479, date: '2026-12-27T15:00' })], {}), null);
});
test('收據補的分類：自訂規則 > 關鍵字 > 店家預設；補過之後中信通知信、帳單不會蓋掉', () => {
  const u = ctx.parseReceipt('ubereats', UBER);
  const cat = (rules, kw) => ctx.receiptPatch(u, pushTxn(), 'm', rules, '餐飲', kw).category;
  assert.deepStrictEqual([cat([], {}), cat([], { '日用': ['測試吐司'] }), cat([{ keyword: 'Uber Eats', category: '交際費' }], {})], ['餐飲', '日用', '交際費']);
  const t = Object.assign(pushTxn({ card: 'ctbc' }), plain(ctx.receiptPatch(u, pushTxn(), 'm', [], '餐飲', {})));
  const p = ctx.mergePatchForPush(t, { last4: '0564', merchant: '優步', storeType: '' }, 'e', '交通');
  assert.strictEqual('merchant' in p || 'category' in p, false);
  assert.deepStrictEqual(plain(ctx.statementFillPatch(t, { merchant: 'X', name: 'X', category: '購物' })), {});
});

console.log('補舊帳（v21）');
test('補舊帳：試跑不寫；先備份再補店名和分類；金額、筆數不變；可以還原', () => {
  const w = metroWorld(null, KW);
  w.esun('2026-12-21T16:36', 348); w.esun('2026-12-22T00:54', 348);
  const rows = [['2026-12-21T16:36', 348], ['2026-12-22T00:54', 348]].map(([date, amount]) => ({ date, amount, card: 'esun', merchant: 'ANTHROPIC', category: '數位／訂閱' }));
  const before = JSON.stringify(w.db.txns);
  assert.strictEqual(w.call('2026-12-25T22:10', { action: 'backfill', rows }).dryRun, true);
  assert.strictEqual(JSON.stringify(w.db.txns), before);
  const r = w.call('2026-12-25T22:10', { action: 'backfill', rows, dryRun: false });
  assert.deepStrictEqual([r.ok, r.backup, r.backedUp], [true, '20261225T2210', 2], JSON.stringify(r));
  assert.deepStrictEqual(w.list().map((t) => [t.amount, t.merchant, t.category]), [[348, 'ANTHROPIC', '數位／訂閱'], [348, 'ANTHROPIC', '數位／訂閱']]);
  assert.strictEqual(JSON.stringify(w.db.backups['20261225T2210'].txns), before);
  assert.strictEqual(w.call('2026-12-25T22:12', { action: 'backfill', restore: r.backup, dryRun: false }).restored, 2);
  assert.strictEqual(JSON.stringify(w.db.txns), before);
});
test('補舊帳：有一筆對不上（金額、時間、自己改過、分類名稱錯）→ 整批不寫', () => {
  const ok = { date: '2026-12-21T16:36', amount: 348, card: 'esun', merchant: 'ANTHROPIC', category: '數位／訂閱' };
  for (const bad of [{ amount: 349 }, { date: '2026-12-22T00:55' }, { category: '數位' }]) {
    const w = metroWorld(null, KW);
    w.esun('2026-12-21T16:36', 348); w.esun('2026-12-22T00:54', 348);
    const before = JSON.stringify(w.db);
    assert.strictEqual(w.call('2026-12-25T22:10', { action: 'backfill', dryRun: false, rows: [ok, { ...ok, date: '2026-12-22T00:54', ...bad }] }).ok, false);
    assert.strictEqual(JSON.stringify(w.db), before);
  }
  const w = metroWorld(null, KW); w.esun('2026-12-21T16:36', 348); w.list()[0].catManual = true;
  assert.strictEqual(w.call('2026-12-25T22:10', { action: 'backfill', dryRun: false, rows: [ok] }).ok, false);
});

// ---------- v22：Wallet 其他卡、玉山合併、國泰彙整信 ----------
console.log('Cards v22');
test('卡別：玉山、Costco（富邦）、Richart（台新）認得出來', () => {
  assert.deepStrictEqual(['玉山悠遊聯名卡', 'Costco聯名卡', 'Richart卡（原玫瑰）', 'Richart卡（原FlyGo）', '國泰世華CUBE卡（原KOKO卡）', '中信中油VIP感應御璽卡'].map((x) => cardFromName(x)),
    ['esun', 'fubon_card', 'taishin', 'taishin', '3040', '3638']);
});
test('玉山：通知先到、Apple Pay 先到，都只有一筆，留 Apple Pay 的店名', () => {
  const a = metroWorld();
  a.esun('2026-12-26T12:00', 120); a.pay('2026-12-26T12:01', 'Cafe', 'NT$120', '玉山悠遊聯名卡');
  assert.deepStrictEqual(a.list().map((t) => [t.merchant, t.amount, t.card]), [['Cafe', 120, 'esun']]);
  a.esun('2026-12-26T12:02', 120); // 同一則通知重送
  assert.strictEqual(a.list().length, 1);
  const b = metroWorld();
  b.pay('2026-12-26T12:00', 'Cafe', 'NT$120', '玉山悠遊聯名卡');
  assert.match(b.esun('2026-12-26T12:01', 120), /沒有重複/);
  assert.deepStrictEqual([b.list().length, b.sum()], [1, 120]);
});
test('玉山：10 分鐘內真的買兩次同金額 → 還是兩筆', () => {
  const a = metroWorld();
  a.esun('2026-12-26T12:00', 50); a.pay('2026-12-26T12:00', 'A', 'NT$50', '玉山悠遊聯名卡');
  a.esun('2026-12-26T12:06', 50);
  assert.strictEqual(a.sum(), 100);
  const b = metroWorld();
  b.pay('2026-12-26T12:00', 'A', 'NT$50', '玉山悠遊聯名卡'); b.esun('2026-12-26T12:01', 50);
  b.pay('2026-12-26T12:06', 'A', 'NT$50', '玉山悠遊聯名卡'); b.esun('2026-12-26T12:07', 50);
  assert.strictEqual(b.sum(), 100);
});
test('Costco：Apple Pay 記過 → 匯入富邦帳單不會再記一次', () => {
  const w = metroWorld();
  w.pay('2026-12-26T15:00', 'Costco', 'NT$1,999', 'Costco聯名卡');
  const rows = [{ date: '2026-12-26', amount: 1999, merchant: '好市多' }];
  assert.strictEqual(w.statement(rows, true, 'fubon').rows[0].status, 'matched');
  w.statement(rows, false, 'fubon');
  assert.deepStrictEqual([w.list().length, w.sum()], [1, 1999]);
});
const cathayMail = (items) => `<table><tr><td><table><tr><td>卡號後4碼： 3040</td></tr></table>${items.map(([d, tm, n, m, ty, rg]) => `
  <table class="spend-table"><tbody><tr><td class="style_head">卡別</td><td>行動卡號後4碼</td><td>授權日期</td><td>授權時間</td><td>消費地區</td></tr>
  <tr><td>正卡</td><td>    </td><td>${d}</td><td>${tm}</td><td>${rg === undefined ? 'TW' : rg}</td></tr>
  <tr><td colspan="2">消費金額</td><td>商店名稱</td><td>消費類別</td><td>備註</td></tr>
  <tr><td colspan="2">${n}</td><td>${m}</td><td>${ty}</td><td>&nbsp;</td></tr></tbody></table>`).join('')}</td></tr></table>`;
test('國泰彙整信：解析多筆；格式不認得就回報，不亂記', () => {
  const r = plain(ctx.parseCathayHtml(cathayMail([['2026/12/27', '16:39', 'NT$3', 'ｍｏｍｏ', '一般購物'], ['2026/12/27', '13:01', 'NT$1,400', '', '交通∕運輸', '']])));
  assert.deepStrictEqual(r, { rows: [
    { last4: '3040', date: '2026-12-27T16:39', amount: 3, merchant: 'momo', storeType: '一般購物', region: 'TW' },
    { last4: '3040', date: '2026-12-27T13:01', amount: 1400, merchant: '', storeType: '交通/運輸', region: '' }], errors: [] });
  assert.strictEqual(ctx.parseCathayHtml(cathayMail([['2026/12/27', '16:39', 'US$3', 'x', 'y']])).errors.length, 1);
});
test('國泰：Apple Pay＋通知＋隔天的信 → 只有一筆；漏記的補上；重跑不變', () => {
  const w = metroWorld();
  w.pay('2026-12-27T13:01', 'Store', 'NT$400', '國泰世華CUBE卡（原KOKO卡）');
  w.cathayPush('2026-12-27T13:01', 400, '交通／運輸');
  const html = cathayMail([['2026/12/27', '13:01', 'NT$400', '', '交通∕運輸'], ['2026/12/27', '18:00', 'NT$88', '測試店', '一般購物']]);
  assert.deepStrictEqual(w.cathayMail(html, true).rows.map((r) => r.status), ['matched', 'new']);
  assert.strictEqual(w.list().length, 1, '試跑不寫入');
  w.cathayMail(html, false); w.cathayMail(html, false);
  assert.deepStrictEqual([w.list().length, w.sum()], [2, 488]);
  assert.deepStrictEqual(w.list().map((t) => [t.category, t.merged]), [['交通', true], ['購物', false]]);
});
test('國泰：12/26 以前沒記到的只列出來，不補舊帳', () => {
  const w = metroWorld();
  const r = w.cathayMail(cathayMail([['2026/12/18', '13:01', 'NT$400', '', '交通∕運輸']]), false);
  assert.deepStrictEqual([r.rows[0].status, w.list().length], ['old', 0]);
  const v = metroWorld();
  v.cathayPush('2026-12-18T13:01', 400, '交通／運輸');
  const before = plain(v.list());
  v.cathayMail(cathayMail([['2026/12/18', '13:01', 'NT$400', '', '交通∕運輸']]), false);
  assert.deepStrictEqual(plain(v.list()), before, '對得到的舊帳也不改');
});

// ---------- v23：捷運記在搭車那天 ----------
console.log('Metro date v23');
test('捷運扣款記在前一天最後一次感應的時間；隔天的信、帳單都不會多記一筆', () => {
  const w = metroWorld(null, KW);
  for (const t of ['15:38', '15:59', '16:44', '17:12']) w.tap(`2026-12-26T${t}`, '');
  w.push('2026-12-27T02:39', 50); w.push('2026-12-27T02:39', 50);
  assert.deepStrictEqual(w.list().map((t) => [t.date, t.bankDate, t.amount, t.metroGuess]), [['2026-12-26T17:12', '2026-12-27T02:39', 50, true]]);
  for (let i = 0; i < 2; i++) w.email('m', [['2026-12-27T02:39', 50, MRT]]);
  assert.deepStrictEqual(w.list().map((t) => [t.date, t.card, t.merged, t.metroGuess]), [['2026-12-26T17:12', '0564', true, undefined]]);
  const r = w.statement([{ date: '2026-12-27', amount: 50, merchant: MRT, card: '0564' }], false);
  assert.deepStrictEqual([r.rows[0].status, r.rows[0].diff, w.list().length], ['matched', 0, 1]);
});
test('沒有感應紀錄 → 23:59；跨月、過午夜出站也記前一天；白天的時間不動', () => {
  const w = metroWorld(null, KW);
  w.push('2027-01-01T02:12', 60);
  assert.strictEqual(w.list()[0].date, '2026-12-31T23:59');
  const f = (d, at) => plain(ctx.metroRideFields(d, { a: { at } }));
  assert.strictEqual(f('2026-12-27T02:39', '2026-12-27T00:20').date, '2026-12-26T23:59');
  assert.strictEqual(f('2026-12-27T02:39', '2026-12-25T18:00').date, '2026-12-26T23:59');
  assert.deepStrictEqual(f('2026-12-27T14:39', '2026-12-26T18:00'), {});
});
test('猜錯了（信、Apple Pay 說不是捷運）→ 日期改回銀行寫的，不會多一筆', () => {
  const w = metroWorld(null, KW);
  w.push('2026-12-27T02:40', 85);
  w.email('m', [['2026-12-27T02:40', 85, '統一超商測試店', '生活繳費/外送/電商<br>行動支付']]);
  assert.deepStrictEqual(w.list().map((t) => [t.date, t.bankDate, t.merchant]), [['2026-12-27T02:40', undefined, '統一超商測試店']]);
  const x = metroWorld(null, KW);
  x.push('2026-12-27T02:40', 85); x.shop('2026-12-27T02:41', 'Bar', 'NT$85');
  assert.deepStrictEqual(x.list().map((t) => [t.date, t.bankDate, t.merchant]), [['2026-12-27T02:40', undefined, 'Bar']]);
});
test('沒收到通知：直接用信、用帳單記的捷運也記前一天', () => {
  const w = metroWorld(null, KW);
  w.email('m', [['2026-12-27T02:39', 50, MRT]]);
  assert.deepStrictEqual(w.list().map((t) => [t.date, t.bankDate]), [['2026-12-26T23:59', '2026-12-27T02:39']]);
  assert.match(w.push('2026-12-27T02:39', 50), /沒有重複/);
  const s = metroWorld(null, KW);
  const rows = [{ date: '2026-12-27', amount: 50, merchant: MRT, card: '0564' }, { date: '2026-12-27', amount: 90, merchant: '一般店', card: '0564' }];
  s.statement(rows, false); s.statement(rows, false);
  assert.deepStrictEqual(s.list().map((t) => t.date), ['2026-12-26T23:59', '2026-12-27T12:00']);
});
test('3 點多入帳、當下沒猜 → 信確認是捷運後記前一天', () => {
  const w = metroWorld(null, KW);
  w.push('2026-12-27T03:05', 50);
  assert.strictEqual(w.list()[0].date, '2026-12-27T03:05');
  w.email('m', [['2026-12-27T03:05', 50, MRT]]);
  assert.deepStrictEqual(w.list().map((t) => [t.date, t.bankDate, t.merchant]), [['2026-12-26T23:59', '2026-12-27T03:05', MRT]]);
});
test('連續兩天同金額 → 各記各的，信和帳單都不會配錯、多記', () => {
  const w = metroWorld(null, KW);
  w.push('2026-12-26T02:12', 60); w.push('2026-12-27T02:12', 60);
  w.email('m', [['2026-12-26T02:12', 60, MRT]]); w.email('n', [['2026-12-27T02:12', 60, MRT]]);
  const r = w.statement(['26', '27'].map((d) => ({ date: `2026-12-${d}`, amount: 60, merchant: MRT, card: '0564' })), false);
  assert.deepStrictEqual([w.list().map((t) => t.date), r.rows.map((x) => x.diff)], [['2026-12-25T23:59', '2026-12-26T23:59'], [0, 0]]);
});

// ---------- 1.16.0：捷運金額待確認（confirm.js）----------
console.log('Metro pending 1.16.0');
const tapsOf = (...at) => Object.fromEntries(at.map((a, i) => [String(i), { at: a, hasAmount: false, card: 'unknown' }]));
const wait = (taps, txns, not, now) => plain(CF.metroPending(taps, txns, not, now));
test('一天兩趟 → 只有一筆待確認，時間是最後一次出站；剛進站還不顯示', () => {
  const t = tapsOf('2026-12-26T15:38', '2026-12-26T15:59', '2026-12-26T16:44', '2026-12-26T17:12');
  const r = wait(t, [], {}, '2026-12-26T17:20');
  assert.deepStrictEqual([r.length, r[0].day, r[0].date, r[0].trips.length, r[0].ask], [1, '2026-12-26', '2026-12-26T17:12', 2, false]);
  assert.strictEqual(wait(tapsOf('2026-12-26T15:38'), [], {}, '2026-12-26T15:50').length, 0);
  assert.strictEqual(wait(tapsOf('2026-12-26T15:38'), [], {}, '2026-12-26T18:30').length, 1);
});
test('那天的捷運入帳出現 → 待確認消失；別天的、像捷運的店名不影響', () => {
  const t = tapsOf('2026-12-26T16:44', '2026-12-26T17:12');
  const now = '2026-12-27T09:00';
  for (const x of [{ merchant: '台北捷運', date: '2026-12-26T17:12' }, { merchant: '臺北大眾捷運股份有限公', date: '2026-12-26T23:59' }, { merchant: '我改的', metroGuess: true, date: '2026-12-26T17:12' }, { merchant: '台北捷運', date: '2026-12-27T02:12' }]) {
    assert.strictEqual(wait(t, [x], {}, now).length, 0, JSON.stringify(x));
  }
  for (const x of [{ merchant: '台北捷運', date: '2026-12-25T17:12' }, { merchant: '連支＊美芝城 捷運新埔', date: '2026-12-26T08:00' }]) assert.strictEqual(wait(t, [x], {}, now).length, 1);
});
test('回答不是捷運 → 不顯示，但之後再搭還是會顯示；3 天沒入帳才問；有金額的感應不算', () => {
  const t = tapsOf('2026-12-26T09:00', '2026-12-26T09:20', '2026-12-26T18:00', '2026-12-26T18:20');
  const now = '2026-12-26T20:00';
  assert.strictEqual(wait(t, [], { '2026-12-26': '2026-12-26T18:20' }, now).length, 0);
  assert.strictEqual(wait(t, [], { '2026-12-26': '2026-12-26T09:20' }, now)[0].trips.length, 1);
  assert.deepStrictEqual([wait(t, [], {}, '2026-12-29T18:00')[0].ask, wait(t, [], {}, '2026-12-29T18:21')[0].ask], [false, true]);
  assert.strictEqual(wait({ a: { at: '2026-12-26T09:00', hasAmount: true } }, [], {}, now).length, 0);
  assert.deepStrictEqual([wait(null, null, null, now), wait(tapsOf('2026-12-26T23:50', '2026-12-27T00:15'), [], {}, '2026-12-27T01:00')[0].date], [[], '2026-12-26T23:59']);
});
test('是捷運只問一次；同一天又搭才再問；之後按「不是捷運」不會動到已經確認的那趟（1.16.1）', () => {
  const now = '2026-12-26T20:00';
  const w2 = (taps, not, yes) => plain(CF.metroPending(taps, [], not, now, yes));
  const one = tapsOf('2026-12-26T09:00', '2026-12-26T09:20');
  const two = tapsOf('2026-12-26T09:00', '2026-12-26T09:20', '2026-12-26T18:00', '2026-12-26T18:20');
  const yes = { '2026-12-26': '2026-12-26T09:20' };
  assert.deepStrictEqual([w2(one, {}, {})[0].sure, w2(one, {}, yes)[0].sure, w2(two, {}, yes)[0].sure], [false, true, false]);
  const r = w2(two, { '2026-12-26': '2026-12-26T18:20' }, yes);
  assert.deepStrictEqual([r[0].trips.length, r[0].lastAt, r[0].sure], [1, '2026-12-26T09:20', true]);
});

console.log(`\n${passed} 通過，${failed} 失敗`);
process.exit(failed ? 1 : 0);
