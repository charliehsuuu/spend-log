/**
 * 捷運即時記帳（Apps Script v18，2026/12/24 Charlie）。純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 *
 * 進站、出站感應時捷徑送來的店名是空的。有送金額 → 當下記一筆「台北捷運」（transit: true）。
 * 中信隔天凌晨把一天的車資合成一筆入帳 → 跟那天已記的車資加總核對：
 *   一樣 → 標成已核對，不新增；不一樣 → 以中信為準，只補差額（可能是負的）。
 * 核對過的中信入帳記在 meta/metroSettled，月底帳單比對時用，不會再加一次。
 */
const METRO_NAME = '台北捷運';
const METRO_CARDS = ['0564', '3638'];
const METRO_TRIP_MIN = 150; // 進站到出站最多隔多久算同一趟
const METRO_SETTLE_MIN = 3 * 24 * 60; // 中信入帳往前找幾天內的車資
const METRO_DAY_START_MIN = 4 * 60; // 凌晨 4 點前算前一天（末班車）

/** 中信通知信、帳單上的店名是不是台北捷運公司（「連支＊美芝城 捷運新埔」這種店名不算） */
function isMetroMerchant(name) {
  return /[臺台]北大眾捷運/.test(String(name || ''));
}

/**
 * 沒有店名的感應要怎麼處理：
 * - none   ：沒有金額、或卡別不明 → 不記，等中信入帳
 * - push   ：同卡、同金額的刷卡通知 10 分鐘內已經記了 → 是一般消費，不重複記
 * - replace：這是出站，進站時已經先記了一筆 → 改那筆的金額、時間（一趟只記一次）
 * - create ：新增
 * @param {Object} tap         tapRecord_ 的結果
 * @param {Object|null} last   上一次感應 { at, card, role, txnId }（/meta/metroLast）
 * @param {Object[]} candidates 前後 METRO_TRIP_MIN 內的交易
 * @return {{action: string, role: 'in'|'out', id?: string}}
 */
function decideMetroTap(tap, last, candidates) {
  const gap = last ? minutesOf(tap.at) - minutesOf(last.at) : NaN;
  const role = last && last.card === tap.card && last.role === 'in' && gap >= 0 && gap <= METRO_TRIP_MIN ? 'out' : 'in';
  if (!tap.hasAmount || !(tap.amount > 0) || METRO_CARDS.indexOf(tap.card) < 0) return { action: 'none', role };
  const push = findPushForApplePay({ date: tap.at, amount: tap.amount, card: tap.card }, candidates);
  if (push) return { action: 'push', role, id: push.id };
  if (role === 'out' && last.txnId) {
    const first = (candidates || []).find((c) => c.id === last.txnId && c.transit === true && c.merged !== true);
    if (first) return { action: 'replace', role, id: first.id };
  }
  return { action: 'create', role };
}

/** 一趟捷運 → 要寫進 Firebase 的交易（createdAt 由呼叫端加） */
function metroTxn(tap) {
  return {
    date: tap.at,
    amount: tap.amount,
    merchant: METRO_NAME,
    merchantRaw: '',
    category: '交通',
    card: tap.card,
    cardName: '',
    source: 'applepay',
    storeType: '',
    txnType: '',
    note: '',
    merged: false,
    transit: true,
  };
}

/**
 * 中信的一筆捷運入帳，對到哪一天的車資：同卡、還沒核對、入帳前 3 天內，以「天」為單位。
 * 先找加總剛好一樣的那天（最近的優先），沒有就用最近的那天。沒有任何車資 → null（照一般信件記）。
 * @param {{date: string, amount: number, card: string}} row  card 'ctbc' = 兩張中信卡都可能（刷卡通知沒寫）
 * @return {{ids: string[], sum: number, diff: number, date: string}|null}  date = 那天最後一趟的時間
 */
function settleMetro(row, candidates, used) {
  const t = minutesOf(row.date);
  const days = {};
  (candidates || []).forEach((c) => {
    if (!c || c.transit !== true || c.merged === true || c.source !== 'applepay' || (used && used[c.id])) return;
    if (row.card !== 'ctbc' && String(c.card) !== String(row.card)) return;
    const gap = t - minutesOf(c.date);
    if (!(gap >= 0 && gap <= METRO_SETTLE_MIN)) return;
    const key = `${shiftMinutes(c.date, -METRO_DAY_START_MIN).slice(0, 10)}_${c.card}`;
    (days[key] = days[key] || []).push(c);
  });
  const groups = Object.keys(days).sort().reverse().map((k) => {
    const list = days[k];
    const sum = list.reduce((s, c) => s + Math.round(Number(c.amount) || 0), 0);
    return { ids: list.map((c) => c.id), sum, diff: Math.round(Number(row.amount)) - sum, date: list.map((c) => c.date).sort().pop() };
  });
  return groups.find((g) => g.diff === 0) || groups[0] || null;
}

/** 凌晨的中信刷卡通知（沒有店名）金額剛好等於還沒核對的車資 → 就是捷運入帳，不新增；回那天的車資，否則 null */
function metroPushMatch(txn, candidates) {
  if (txn.card !== 'ctbc' || Number(String(txn.date).slice(11, 13)) >= 6) return null;
  const s = settleMetro(txn, candidates);
  return s && s.diff === 0 ? s : null;
}

/**
 * v23（2026/12/27 Charlie：「記錄清楚正確的消費日期」）：中信的捷運入帳是前一天的車資，隔天凌晨才請款
 * → 日期改記前一天，時間用那天最後一次感應，沒有感應紀錄（或過了午夜才出站）記 23:59。
 * 銀行寫的時間留在 bankDate，之後跟通知信、帳單比對用（bankDateOf）。
 * 不是凌晨 0～6 點的不動，回 {}。
 * @param {string} postedAt  銀行寫的時間
 * @param {Object|null} taps /meta/noMerchantTaps
 * @return {{date: string, bankDate: string}|{}}
 */
function metroRideFields(postedAt, taps) {
  if (!(Number(String(postedAt).slice(11, 13)) < 6)) return {};
  const day = shiftMinutes(postedAt, -24 * 60).slice(0, 10);
  const end = `${day}T23:59`;
  const last = Object.keys(taps || {}).map((k) => String((taps[k] && taps[k].at) || ''))
    .filter((at) => at >= `${day}T04:00` && at <= postedAt).sort().pop();
  return { date: last && last < end ? last : end, bankDate: postedAt };
}

/** v23：帳單上的捷運（只有日期，也是入帳日）→ 記前一天 */
function metroStatementFields(day, taps) {
  return Object.assign(metroRideFields(`${day}T03:00`, taps), { bankDate: `${day}T12:00` });
}

/** v23：猜錯了、其實不是捷運 → 日期改回銀行寫的 */
function bankDateRestore(txn) {
  return txn.bankDate ? { date: txn.bankDate, bankDate: null } : {};
}

/**
 * v19（2026/12/24 Charlie）：凌晨 2 點多的中信刷卡通知沒有店名，但幾乎一定是捷運合成一筆的入帳
 * （9～11 月通知信 02:00～02:59 的 12 筆全部是捷運）→ 當下就記「台北捷運・交通」，metroGuess: true。
 * 隔天通知信來再確認：不是捷運就改成銀行的店名、分類（pushNamePatch）。
 * v23：日期記前一天（metroRideFields）。
 * @return {Object} 要蓋上去的欄位；不是這種通知回 {}
 */
function metroGuessFields(txn, taps) {
  if (txn.card !== 'ctbc' || txn.merchant || String(txn.date).slice(11, 13) !== '02') return {};
  return Object.assign({ merchant: METRO_NAME, category: '交通', metroGuess: true }, metroRideFields(txn.date, taps));
}

/**
 * 核對結果 → 要寫入的欄位（路徑相對於 users/{uid}）。
 * @param {Object} s       settleMetro 的結果
 * @param {Object} bank    { id, date, amount, card, merchant, storeType, txnType, emailMsgId }；id = 中信那筆的 id（e_… 或 s_…）
 * @param {string=} pushId 凌晨刷卡通知已經先記成一筆的話，那筆要拿掉（車資已經有了）
 */
function metroSettleUpdates(s, bank, pushId) {
  const u = {};
  s.ids.forEach((id) => {
    u[`txns/${id}/merged`] = true;
    u[`txns/${id}/emailMerchant`] = bank.merchant || '';
    if (bank.emailMsgId) u[`txns/${id}/emailMsgId`] = bank.emailMsgId;
  });
  if (pushId) u[`txns/${pushId}`] = null;
  if (s.diff !== 0) {
    u[`txns/${bank.id}`] = {
      date: s.date,
      amount: s.diff,
      merchant: `${METRO_NAME}（車資差額）`,
      merchantRaw: bank.merchant || '',
      category: '交通',
      card: bank.card,
      source: bank.emailMsgId ? 'email' : 'statement',
      storeType: bank.storeType || '',
      txnType: bank.txnType || '',
      note: `中信入帳 ${bank.amount} 元，當下記了 ${s.sum} 元`,
      emailMsgId: bank.emailMsgId || '',
      merged: true,
      transit: true,
      createdAt: { '.sv': 'timestamp' },
    };
  }
  // 帳單核對的那筆由 meta/statementRows 記住，這裡只記通知信的
  if (bank.emailMsgId) u[`meta/metroSettled/${bank.id}`] = { date: bank.date, amount: bank.amount, card: bank.card };
  return u;
}

/**
 * 帳單比對用的「既有交易」：核對過的車資、差額拿掉，換成中信實際入帳的那一筆（金額才對得起來）。
 * @param {Object[]} existing
 * @param {Object|null} settled  /meta/metroSettled
 */
function statementPool(existing, settled) {
  const bank = Object.keys(settled || {}).map((id) => Object.assign({ id, source: 'email' }, settled[id]));
  return (existing || []).filter((t) => t.transit !== true).concat(bank);
}

/** 當成捷運記的那筆，10 分鐘內就有同金額的一般消費通知信 → 其實不是捷運，改成銀行的店名、分類 */
function notMetroPatch(txn, row, category) {
  if (txn.transit !== true || isMetroMerchant(row.merchant)) return {};
  const patch = { merchant: row.merchant, merchantRaw: row.merchant, transit: null };
  if (txn.catManual !== true) patch.category = category; // v20：自己選的分類不蓋掉
  return patch;
}
