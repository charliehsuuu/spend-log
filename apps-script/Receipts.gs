/**
 * 用店家收據補店名（v21，2026/12/25 Charlie 同意）：玉山通知沒有店名、中信有時只寫 LINE Pay，
 * 所以讀 Gmail 裡 Uber Eats、Google Play 的收據，金額、時間、卡都對得上、而且只有一筆符合，才補店名和分類。
 *
 * - 只補店名看不出來、分類還是「其他」、不是 Charlie 自己選分類的那筆（canReclassify）。
 * - 只管 RECEIPT_START 之後的消費；之前的舊帳不動。
 * - 配到的信記在 /users/{uid}/meta/receiptMsgs/{msgId} = 交易 id，重跑不重做；配不到的 7 天內每小時再找一次。
 * 上半部是純函式（可在電腦上用 node 測試），下半部才呼叫 Gmail／Firebase。
 */

const RECEIPT_START = '2026-12-26T00:00'; // 發布當下的時間，只管之後的新消費
const RECEIPT_SENDERS = [
  { shop: 'ubereats', domain: 'uber.com', query: 'from:noreply@uber.com "Uber Eats"', category: '餐飲' },
  { shop: 'googleplay', domain: 'google.com', query: 'from:googleplay-noreply@google.com {subject:訂單收據 subject:receipt}', category: '數位／訂閱' },
];
const RECEIPT_LOOKBACK = '7d';
const RECEIPT_WINDOW_MIN = 20;
const RECEIPT_CTBC_CARDS = ['0564', '3638'];
const RECEIPT_OTHER_CARDS = ['0564', '3638', '3040']; // 收據寫這幾張卡 → 一定不是玉山

/** HTML 或文字 → 乾淨的一行（數字實體、零寬字元、表格線都處理掉） */
function receiptText_(htmlOrText) {
  const raw = /<[a-z]/i.test(String(htmlOrText)) ? htmlToText(htmlOrText) : String(htmlOrText || '');
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
    .replace(/&(bull|middot);/g, '•')
    .replace(/[\u00ad\u034f\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 「2026 年 12 月 25 日 下午 12:26」「2026年12月25日 晚上9:03:47」「Sep 28, 2026 12:54 PM」→ 'YYYY-MM-DDTHH:mm'，認不出回 '' */
function receiptDate_(text) {
  const p = (x) => String(x).padStart(2, '0');
  const zh = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*,?\s*(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上)\s*(\d{1,2}):(\d{2})/);
  if (zh) {
    let h = Number(zh[5]);
    if (/凌晨|清晨|早上|上午/.test(zh[4])) h = h === 12 ? 0 : h;
    else if (zh[4] === '晚上' && h === 12) h = 0;
    else if (h < 12 && !(zh[4] === '中午' && h === 11)) h += 12;
    return `${zh[1]}-${p(zh[2])}-${p(zh[3])}T${p(h)}:${zh[6]}`;
  }
  const en = text.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2})(?::\d{2})? ?([AP])M/i);
  if (!en) return '';
  const mon = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(en[1].toLowerCase()) + 1;
  const h = (Number(en[4]) % 12) + (en[6].toUpperCase() === 'P' ? 12 : 0);
  return `${en[3]}-${p(mon)}-${p(en[2])}T${p(h)}:${en[5]}`;
}

/** 只收台幣整數；外幣、有小數的回 NaN */
function receiptAmount_(s) {
  const m = String(s || '').match(/^(?:NT|TWD ?)?\$ ?([\d,]+)(?:\.(\d{1,2}))?$/);
  if (!m || Number(m[2] || 0) !== 0) return NaN;
  const n = Number(m[1].replace(/,/g, ''));
  return n > 0 ? n : NaN;
}

/**
 * @param {string} shop  RECEIPT_SENDERS 的 shop
 * @return {{ok: true, shop, date, amount, name, last4, renewal} | {ok: false, reason: string}}
 */
function parseReceipt(shop, htmlOrText) {
  const text = receiptText_(htmlOrText);
  const fail = (reason) => ({ ok: false, reason });
  const date = receiptDate_(text);
  if (!date) return fail('找不到訂單時間');
  const MONEY = '((?:[A-Z]{2,3} ?)?[$€£¥] ?[\\d,]+(?:\\.\\d{1,2})?)';
  const card = text.match(/(?:Mastercard|Visa|JCB|American Express)[^\dA-Za-z]{1,12}(\d{4})(?!\d)/i);
  const last4 = card ? card[1] : '';
  let name = '';
  let total = null;
  let renewal = false;
  if (shop === 'ubereats') {
    const n = text.match(/以下是您在 ?(.{1,60}?) ?訂購的電子明細/) || text.match(/Here(?:'|’)s your receipt for (.{1,60}?)\. ?Total/i);
    if (!n) return fail('不是 Uber Eats 訂單');
    name = 'Uber Eats ' + n[1].trim();
    total = text.match(new RegExp('(?:總計|Total) ?' + MONEY));
  } else if (shop === 'googleplay') {
    total = text.match(new RegExp('(?:總計|Total) ?[:：] ?(?:每月|每年|每週)? ?' + MONEY));
    const n = text.match(new RegExp('(?:商品 價格|Item Price) (.{1,80}?) (?:每月|每年|每週)? ?' + MONEY));
    if (!n) return fail('找不到商品名稱');
    name = 'Google Play ' + n[1].trim();
    renewal = /自動續訂|已續訂|Auto-renewing/i.test(text);
  } else return fail('不支援的店家');
  const amount = total ? receiptAmount_(total[1]) : NaN;
  if (!Number.isFinite(amount)) return fail('金額不是台幣整數或找不到');
  return { ok: true, shop, date, amount, name: name.slice(0, 80), last4, renewal };
}

/** 收據上的卡，跟這筆交易的卡有沒有矛盾 */
function receiptCardOk_(txnCard, last4) {
  const c = String(txnCard || '');
  if (c === 'esun') return RECEIPT_OTHER_CARDS.indexOf(last4) < 0;
  if (c === 'ctbc') return RECEIPT_CTBC_CARDS.indexOf(last4) >= 0;
  return /^\d{4}$/.test(c) && c === last4;
}

/**
 * 找收據對應的那一筆：金額相同、時間差 20 分鐘內、卡不矛盾、店名看不出來、分類還是「其他」。
 * 訂閱續訂會提早一天先跟銀行請款（實測：通知比收據早剛好一天）→ 續訂多看「剛好早 24 小時」前後 20 分鐘。
 * 剛好一筆才算；零筆或兩筆以上都回 null（不猜）。
 */
function findReceiptTxn(receipt, txns, usedIds) {
  const at = minutesOf(receipt.date);
  const hits = (txns || []).filter((t) => {
    if (!t || !t.id || (usedIds && usedIds[t.id])) return false;
    if (t.source !== 'push' && t.source !== 'email') return false;
    if (String(t.date) < RECEIPT_START) return false;
    if (!canReclassify(t) || bankNameUseful(t.merchant) || t.receiptMsgId) return false;
    if (Math.round(Number(t.amount)) !== receipt.amount || !receiptCardOk_(t.card, receipt.last4)) return false;
    const gap = at - minutesOf(t.date);
    return Math.abs(gap) <= RECEIPT_WINDOW_MIN || (receipt.renewal && Math.abs(gap - 24 * 60) <= RECEIPT_WINDOW_MIN);
  });
  return hits.length === 1 ? hits[0] : null;
}

/** 要補的欄位：分類照自訂規則、關鍵字；都認不出來用這個店家的預設分類 */
function receiptPatch(receipt, txn, msgId, userRules, fallbackCategory, defaultKeywords) {
  const c = classifyTxn(receipt.name, '', userRules, defaultKeywords);
  const patch = { merchant: receipt.name, category: c.by === 'none' ? fallbackCategory : c.category, receiptMsgId: msgId };
  if (!txn.merchantRaw) patch.merchantRaw = receipt.name;
  return patch;
}

// ===== 以下呼叫 Gmail／Firebase =====

/** 每小時（importFromGmail）最後跑；也可以從網頁應用程式用 action: 'receipts' 試跑（dryRun 不寫入）。 */
function importReceipts_(opts) {
  const dryRun = !!(opts && opts.dryRun);
  const uid = getSettings_().uid;
  const userRules = loadUserRules_(uid);
  const stats = { dryRun, messages: 0, existed: 0, waiting: 0, updated: 0, skipped: [], receipts: [] };
  const used = {};
  for (const src of RECEIPT_SENDERS) {
    const res = Gmail.Users.Messages.list('me', { q: `${src.query} newer_than:${RECEIPT_LOOKBACK}`, maxResults: 50 });
    for (const { id } of res.messages || []) {
      stats.messages++;
      if (fbExists_(`users/${uid}/meta/receiptMsgs/${id}`)) { stats.existed++; continue; }
      const msg = Gmail.Users.Messages.get('me', id, { format: 'full' });
      const check = verifyCtbcSender((msg.payload && msg.payload.headers) || [], src.domain); // 名字是中信，但判斷方式通用
      const r = check.ok ? parseReceipt(src.shop, extractHtml_(id, msg.payload)) : { ok: false, reason: '寄件者驗證沒過：' + check.reason };
      if (!r.ok) {
        stats.skipped.push({ msgId: id, reason: r.reason });
        continue;
      }
      const txns = fbTxnsBetween_(uid, shiftMinutes(r.date, -(24 * 60 + RECEIPT_WINDOW_MIN)), shiftMinutes(r.date, RECEIPT_WINDOW_MIN));
      const txn = findReceiptTxn(r, txns, used);
      stats.receipts.push({ shop: r.shop, date: r.date, matched: !!txn });
      if (!txn) { stats.waiting++; continue; }
      used[txn.id] = true;
      if (dryRun) continue;
      const patch = receiptPatch(r, txn, id, userRules, src.category);
      const updates = { [`meta/receiptMsgs/${id}`]: txn.id };
      Object.keys(patch).forEach((k) => { updates[`txns/${txn.id}/${k}`] = patch[k]; });
      fbPatch_(`users/${uid}`, updates);
      stats.updated++;
    }
  }
  console.log(JSON.stringify({ event: dryRun ? 'receipts_dry_run' : 'receipts_done', messages: stats.messages, existed: stats.existed, waiting: stats.waiting, updated: stats.updated, skipped: stats.skipped.length }));
  return stats;
}
