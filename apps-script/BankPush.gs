/**
 * 刷卡通知記帳：中信、國泰世華（Apps Script v14，2026/12/19 Charlie）。玉山見 EsunPush.gs。
 * 純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 *
 * iPhone 捷徑「收到中國信託／國泰世華的通知時」把通知內文 POST 過來：
 *   中信：「【刷卡通知】您於 2026/12/18 19:41 中信卡消費$105元 (正卡)」
 *         有刷卡時間、金額；沒有店名、沒寫哪張卡 → 卡記 'ctbc'，隔天中信通知信補店名、卡別
 *   國泰：「【刷卡通知】金額NT$11元 卡號末四碼3040於 2026/12/19 16:39在ｍｏｍｏ刷卡，點擊查看消費明細」
 *         有卡號末四碼、時間、金額、店名（有時是類別，例如「交通／運輸」）
 * 同一個 App 也會發存款入帳、廣告通知：不是刷卡通知的一律略過，不記。
 */

const PUSH_FUTURE_MIN = 10; // 通知裡的刷卡時間最多比收到的時間晚 10 分鐘（時鐘誤差）
const PUSH_MAX_AGE_DAYS = 7; // 最多往前 7 天（補記用）
const PUSH_SAME_MIN = 10; // 跟 Apple Pay、銀行通知信是同一筆：同卡、同金額、10 分鐘內
const PUSH_MANUAL_MIN = 24 * 60; // 用＋記過的：同卡、同金額、1 天內
/** 通知記的卡 → 可能是哪幾張卡（中信通知沒寫卡號，兩張中信卡都可能） */
const PUSH_CARD_GROUPS = { ctbc: ['0564', '3638'], esun: ['esun'] };
const pushCardGroup = (card) => PUSH_CARD_GROUPS[card] || [String(card)];
const PUSH_BANK_NAME = { ctbc: '中信', cathay: '國泰' };

/**
 * 是哪一家的通知：'ctbc'｜'cathay'｜'esun'｜''（不是刷卡通知）
 * @param {string} text  已經 normalizePushText_ 過的文字
 */
function pushKind(text) {
  const s = String(text || '');
  if (/【刷卡通知】/.test(s) && /中信卡/.test(s)) return 'ctbc';
  if (/【刷卡通知】/.test(s) && /卡號末四碼/.test(s)) return 'cathay';
  if (/信用卡消費/.test(s)) return 'esun';
  return '';
}

/** 全形英數、符號轉半形（ｍｏｍｏ → momo、／ → /），收斂空白 */
function normalizePushText_(v) {
  const s = cleanText_(v, 400);
  return (s.normalize ? s.normalize('NFKC') : s).replace(/\s+/g, ' ').trim();
}

/** 從 text（優先）或 merchant／amount／card 取出通知文字（沿用 Apple Pay 捷徑的欄位也可以） */
function bankPushText_(body) {
  const b = body && typeof body === 'object' ? body : {};
  const vals = ['text', 'merchant', 'amount', 'card'].map((k) => normalizePushText_(flattenPushValue_(b[k], 0)));
  return vals.find((s) => pushKind(s)) || vals.find(Boolean) || '';
}

/**
 * 沒寫 action，但欄位裡有銀行通知的樣子（【…通知】、信用卡消費）→ 走通知記帳，不當成 Apple Pay。
 * Apple Pay 的店名、金額、卡名不會出現這些字。
 */
function looksLikeBankPush(body) {
  const b = body && typeof body === 'object' ? body : {};
  return ['text', 'merchant', 'amount', 'card']
    .map((k) => normalizePushText_(flattenPushValue_(b[k], 0)))
    .some((s) => /【[^】]{0,12}通知】|信用卡消費/.test(s));
}

/** 'YYYY/M/D' 'H:mm' → 'YYYY-MM-DDTHH:mm'；不是真的日期回 '' */
function pushDate_(y, mo, d, h, mi) {
  const p = (x) => String(x).padStart(2, '0');
  const s = `${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}`;
  const t = minutesOf(s);
  if (!Number.isFinite(t) || +h > 23 || +mi > 59) return '';
  return shiftMinutes(s, 0) === s ? s : ''; // 2/30 這種會被進位成別天 → 不是真的日期
}

/**
 * @param {Object} body  捷徑 POST 的 JSON：{ token, action: 'bank_push', text }
 * @param {string} now   Apps Script 收到的時間 'YYYY-MM-DDTHH:mm'（台灣時間）
 * @return {{ok: true, kind: string, txnId: string, txn: Object}
 *        | {ok: false, skip?: true, kind: string, reason: string, shape: Object}}
 *   skip：不是刷卡通知（存款入帳、廣告），回「略過」，不算失敗
 *   shape 只描述通知文字的長相（數字換成 9），寫 log 用，不含金額、店名
 */
function parseBankPush(body, now) {
  const text = bankPushText_(body);
  const kind = pushKind(text);
  const shape = { kind, text: text.replace(/\d/g, '9').replace(/在.+?刷卡/, '在…刷卡').slice(0, 40) };
  const fail = (reason) => ({ ok: false, kind, reason, shape });

  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(now))) return fail('時間格式不對');
  if (!text) return fail('沒有通知內容');
  if (kind !== 'ctbc' && kind !== 'cathay') return { ok: false, skip: true, kind, reason: '不是刷卡通知', shape };
  if (/退款|退貨|取消|沖正|撤銷|退刷/.test(text)) return fail('退款或取消的通知不記');

  let date = '';
  let amountText = '';
  let currency = '';
  let card = '';
  let merchant = '';
  let note = '';
  if (kind === 'ctbc') {
    const m = text.match(/您於\s*(\d{4})\/(\d{1,2})\/(\d{1,2})\s*(\d{1,2}):(\d{2})\s*中信卡消費\s*([A-Z]{2,3}|新[臺台]幣)?\s*\$?\s*([\d,]+(?:\.\d+)?)\s*元?/);
    if (!m) return fail(/[A-Z]{3}|美元|美金|日圓|日幣|外幣/.test(text) ? '外幣消費，等中信通知信入帳' : '看不懂通知裡的金額或時間');
    date = pushDate_(m[1], m[2], m[3], m[4], m[5]);
    currency = m[6] || '';
    amountText = m[7];
    card = 'ctbc';
    if (/[(（]\s*附卡\s*[)）]/.test(text)) note = '附卡';
  } else {
    const m = text.match(/金額\s*([A-Z]{2,3}|新[臺台]幣)?\s*\$?\s*([\d,]+(?:\.\d+)?)\s*元?\s*卡號末四碼\s*(\d{4})\s*於\s*(\d{4})\/(\d{1,2})\/(\d{1,2})\s*(\d{1,2}):(\d{2})\s*在\s*(.+?)\s*刷卡/);
    if (!m) return fail(/[A-Z]{3}|美元|美金|日圓|日幣|外幣/.test(text) ? '外幣消費，等國泰帳單' : '看不懂通知裡的金額或時間');
    currency = m[1] || '';
    amountText = m[2];
    card = m[3];
    date = pushDate_(m[4], m[5], m[6], m[7], m[8]);
    merchant = cleanText_(m[9], 60);
  }

  if (currency && !/^(NT|NTD|TWD|新[臺台]幣)$/.test(currency)) return fail(kind === 'ctbc' ? '外幣消費，等中信通知信入帳' : '外幣消費，等國泰帳單');
  const num = Number(String(amountText).replace(/,/g, ''));
  if (!Number.isFinite(num) || num <= 0) return fail('金額無法辨識');
  if (num !== Math.floor(num)) return fail('金額有小數，可能是外幣，不記');
  if (num > 1000000) return fail('金額超出範圍');
  if (!date) return fail('通知裡的日期不對');
  const gap = minutesOf(now) - minutesOf(date);
  if (gap < -PUSH_FUTURE_MIN) return fail('通知裡的時間比現在晚，不記');
  if (gap > PUSH_MAX_AGE_DAYS * 24 * 60) return fail('超過 7 天的通知不記');

  return {
    ok: true,
    kind,
    txnId: `p_${date.replace(/[-T:]/g, '')}_${num}_${card}`,
    txn: {
      date,
      amount: num,
      merchant,
      merchantRaw: merchant,
      category: '其他',
      card,
      source: 'push',
      storeType: '',
      txnType: '',
      note,
      merged: false,
    },
  };
}

/**
 * 同卡（中信通知 → 兩張中信卡都算）、同金額、時間差 ≤ windowMin 的交易，取時間最近的。
 * 跟 findMergeCandidate 不同：已經跟通知信合併過的也算（那筆早就記了，通知只是晚到）。
 * @param {Object} txn  通知記的交易（date、amount、card）
 * @param {string[]} sources  要找的來源
 * @param {Object=} usedIds   已經被別則通知配過的交易 id
 */
function findPushMatch_(txn, candidates, sources, windowMin, usedIds) {
  const cards = pushCardGroup(txn.card);
  const t = minutesOf(txn.date);
  let best = null;
  let bestGap = Infinity;
  (candidates || []).forEach((c) => {
    if (!c || sources.indexOf(c.source) < 0) return;
    if (usedIds && usedIds[c.id]) return;
    if (cards.indexOf(String(c.card)) < 0) return;
    if (Math.round(Number(c.amount)) !== Math.round(Number(txn.amount))) return;
    const gap = Math.abs(minutesOf(bankDateOf(c)) - t);
    if (!(gap <= windowMin) || gap >= bestGap) return;
    best = c;
    bestGap = gap;
  });
  return best;
}

/**
 * 寫入前的判斷（純函式）：
 * - applepay：Apple Pay 已經記了同一筆（同卡、同金額、10 分鐘內）→ 不新增
 * - email：銀行通知信已經記了（通知晚到、或補記）→ 不新增
 * - manual：用＋記過（同卡、同金額、1 天內）→ 不新增
 * - create：新增
 * 同一則通知重送：txnId 一樣，寫入前就擋掉（不在這裡判斷）。
 * @param {Object=} usedIds  已經被別則通知配過的交易 id（/meta/pushMatched 的值）
 * @return {{result: 'applepay'|'email'|'manual'|'create', id?: string}}
 */
function decideBankPush(txn, candidates, usedIds) {
  const same = findPushMatch_(txn, candidates, ['applepay', 'email'], PUSH_SAME_MIN, usedIds);
  if (same) return { result: same.source, id: same.id };
  const manual = findPushMatch_(txn, candidates, ['manual'], PUSH_MANUAL_MIN, usedIds);
  if (manual) return { result: 'manual', id: manual.id };
  return { result: 'create' };
}

/**
 * 通知記的那筆，知道真正的店名以後要改哪些欄位（中信通知信、月底帳單共用）。
 * 只補系統自己填的：店名空的、或系統猜的「台北捷運」（metroGuess）；分類是「其他」、或跟著猜的「交通」。
 * Charlie 在 App 改過的店名、分類不蓋掉。
 * @param {string} bankName  銀行寫的店名
 * @param {string} name      要顯示的店名（帳單有對照表時跟 bankName 不同）
 */
function pushNamePatch(pushTxn, bankName, name, category) {
  const patch = {};
  const guessed = pushTxn.metroGuess === true;
  const guessKept = guessed && pushTxn.merchant === METRO_NAME; // 猜的店名沒被改過
  if (guessed) patch.metroGuess = null;
  if (!pushTxn.merchant || guessKept) {
    patch.merchant = guessKept && isMetroMerchant(bankName) ? METRO_NAME : name || '';
    patch.merchantRaw = bankName || '';
  }
  if (guessKept && pushTxn.category === '交通' && pushTxn.catManual !== true) {
    if (!isMetroMerchant(bankName)) patch.category = category || '其他';
  } else if (canReclassify(pushTxn) && category && category !== '其他') patch.category = category;
  if (guessed && !isMetroMerchant(bankName)) Object.assign(patch, bankDateRestore(pushTxn)); // v23：不是捷運 → 日期改回銀行寫的
  return patch;
}

/**
 * v19（2026/12/24 Charlie）：帳單配到通知記的那筆（例：玉山「店名待補」）→ 補店名、分類；其他來源的不動。
 * @param {Object|undefined} txn  配到的既有交易
 * @param {{merchant: string, name: string, category: string}} row  帳單的一筆
 */
function statementFillPatch(txn, row) {
  if (!txn || txn.source !== 'push' || (txn.merchant && txn.metroGuess !== true)) return {};
  return pushNamePatch(txn, row.merchant, row.name, row.category);
}

/**
 * 隔天的中信通知信，併進刷卡當下通知記的那筆：補上店名、卡別、商店類型。
 * Charlie 在 App 改過的店名、分類不蓋掉（通知記的店名是空的、分類是「其他」才補）。
 */
function mergePatchForPush(pushTxn, emailRow, emailMsgId, reclassified) {
  return Object.assign({
    card: emailRow.last4,
    storeType: emailRow.storeType || '',
    txnType: emailRow.txnType || '',
    emailMsgId,
    emailMerchant: emailRow.merchant || '',
    merged: true,
  }, pushNamePatch(pushTxn, emailRow.merchant, emailRow.merchant, reclassified));
}

/**
 * Apple Pay 比通知晚到：通知記的那筆改成 Apple Pay 的（店名、卡別用 Apple Pay 的），之後隔天通知信照 Apple Pay 的規則合併。
 * Charlie 在 App 改過的分類不蓋掉。
 */
function mergePatchPushToApplePay(pushTxn, applePayTxn, reclassified) {
  const patch = {
    merchant: applePayTxn.merchant,
    merchantRaw: applePayTxn.merchant,
    card: applePayTxn.card,
    source: 'applepay',
    pushMerchant: pushTxn.metroGuess === true ? '' : pushTxn.merchant || '',
  };
  if (pushTxn.metroGuess === true) {
    patch.metroGuess = null; // 有 Apple Pay 店名 → 不是捷運
    Object.assign(patch, bankDateRestore(pushTxn));
    if (pushTxn.category === '交通' && pushTxn.catManual !== true) patch.category = reclassified || '其他';
  }
  if (canReclassify(pushTxn) && reclassified && reclassified !== '其他') patch.category = reclassified;
  return patch;
}

/** Apple Pay 這筆可能對到哪一則通知：Apple Pay 的卡 → 通知記的卡（中信卡 → 'ctbc'） */
function pushCardsForApplePay(card) {
  const c = String(card || '');
  const out = [c];
  Object.keys(PUSH_CARD_GROUPS).forEach((k) => { if (PUSH_CARD_GROUPS[k].indexOf(c) >= 0 && out.indexOf(k) < 0) out.push(k); });
  return out;
}

/**
 * Apple Pay 進來時，找還沒合併的通知記帳（同卡群、同金額、10 分鐘內，取最近的）
 */
function findPushForApplePay(apTxn, candidates) {
  if (!apTxn || !apTxn.card || apTxn.card === 'unknown') return null;
  const cards = pushCardsForApplePay(apTxn.card);
  const t = minutesOf(apTxn.date);
  let best = null;
  let bestGap = Infinity;
  (candidates || []).forEach((c) => {
    if (!c || c.source !== 'push' || c.merged === true) return;
    if (cards.indexOf(String(c.card)) < 0) return;
    if (Math.round(Number(c.amount)) !== Math.round(Number(apTxn.amount))) return;
    const gap = Math.abs(minutesOf(bankDateOf(c)) - t);
    if (!(gap <= PUSH_SAME_MIN) || gap >= bestGap) return;
    best = c;
    bestGap = gap;
  });
  return best;
}
