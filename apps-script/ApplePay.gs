/**
 * Apple Pay 捷徑送來的資料（SPEC 第 5 節）。純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 */

/**
 * @param {Object} body  捷徑 POST 的 JSON（已解析）：{ token, merchant, amount, card }
 * @param {string} now   Apps Script 收到資料的時間 'YYYY-MM-DDTHH:mm'（台灣時間）；捷徑傳的時間一律不用
 * @return {{ok: true, txnId: string, txn: Object} | {ok: false, reason: string, shape: Object}}
 *   shape 只描述欄位「長相」（型別、數字換成 9），寫 log 用，不含店名與金額
 *   沒有店名時多一個 tap（v17，見 tapRecord_），由 Metro.gs 決定要不要記
 */
function parseApplePayPayload(body, now) {
  const b = body && typeof body === 'object' ? body : {};
  const shape = { merchant: typeof b.merchant, amount: shapeOf_(b.amount), card: typeof b.card };
  const fail = (reason) => ({ ok: false, reason, shape });

  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(now))) return fail('時間格式不對');
  const merchant = cleanText_(b.merchant, 100);
  if (!merchant) return Object.assign(fail('沒有店名'), { tap: tapRecord_(b, now) });
  const amt = parseTwdAmount_(b.amount);
  if (amt.foreign) return fail('外幣消費，等銀行通知信入帳');
  if (!Number.isFinite(amt.value) || amt.value === 0) return fail('金額無法辨識');
  if (Math.abs(amt.value) > 1000000) return fail('金額超出範圍');

  const cardName = cleanText_(b.card, 60);
  const card = cardFromName(cardName);
  return {
    ok: true,
    txnId: `a_${now.replace(/[-T:]/g, '')}_${amt.value}_${card}`,
    txn: {
      date: now,
      amount: amt.value,
      merchant,
      merchantRaw: merchant,
      category: '其他',
      card,
      cardName: card === 'unknown' ? cardName : '',
      source: 'applepay',
      storeType: '',
      txnType: '',
      note: '',
      merged: false,
    },
  };
}

/**
 * 沒有店名的感應（v17，2026/12/24 Charlie）：捷運進站、出站。有金額就當下記帳（v18，Metro.gs），
 * 每次都把「哪張卡、有沒有金額」留在 meta/noMerchantTaps。
 * hasAmount：有認得出來、不是 0 的台幣金額；amountRaw：捷徑送來的金額原文（最多 40 字），沒送就是空字串
 */
function tapRecord_(b, now) {
  const amt = parseTwdAmount_(b.amount);
  const hasAmount = !amt.foreign && Number.isFinite(amt.value) && amt.value !== 0;
  const cardName = cleanText_(b.card, 60);
  return {
    at: now,
    card: cardFromName(cardName),
    cardName,
    hasAmount,
    amount: hasAmount ? amt.value : 0,
    amountRaw: cleanText_(b.amount, 40),
    amountType: b.amount === null ? 'null' : typeof b.amount,
  };
}

/** Wallet 卡片名稱 → 末四碼。【待確認】實際卡名，第一次嗶卡後定稿 */
function cardFromName(name) {
  const n = String(name || '').toUpperCase();
  if (/0564/.test(n) || /LINE\s*PAY/.test(n)) return '0564';
  if (/3638/.test(n) || /中油/.test(n)) return '3638';
  if (/3040/.test(n) || /國泰|CATHAY|CUBE/.test(n)) return '3040'; // v14：國泰世華卡【待確認】Wallet 卡名
  // v22（2026/12/25 Charlie 把 Wallet 的卡都加進捷徑）：卡名照 iPhone 捷徑裡看到的
  if (/玉山/.test(n)) return 'esun';
  if (/COSTCO|富邦/.test(n)) return 'fubon_card'; // Costco 聯名卡是富邦發的
  if (/RICHART|台新/.test(n)) return 'taishin';
  return 'unknown';
}

/**
 * 台幣金額清洗：「NT$1,234.00」「$95」「95 元」→ 整數；外幣（US$、¥、JPY…）回 foreign。
 * @return {{value: number, foreign: boolean}}
 */
function parseTwdAmount_(v) {
  if (typeof v === 'number') return { value: Number.isFinite(v) ? Math.round(v) : NaN, foreign: false };
  const s = String(v === null || v === undefined ? '' : v).trim();
  const rest = s.replace(/[\d.,\s]/g, '').replace(/[-−－]/g, '').toUpperCase();
  const TWD = ['', '$', 'NT$', 'NT', 'NTD', 'TWD', '元', 'NT$元', '$元', 'NTD$', 'TWD$'];
  if (TWD.indexOf(rest) < 0) {
    const foreign = /[¥€£₩฿₫₹]/.test(rest) || /^[A-Z]{1,3}\$$/.test(rest) || /^[A-Z]{3}$/.test(rest);
    return { value: NaN, foreign };
  }
  const digits = s.replace(/[^\d.]/g, '');
  if (!/\d/.test(digits)) return { value: NaN, foreign: false };
  const n = Math.round(Number(digits));
  if (!Number.isFinite(n)) return { value: NaN, foreign: false };
  return { value: /[-−－]/.test(s) ? -n : n, foreign: false };
}

/** 去掉控制字元、零寬字元、雙向文字控制字元（避免顯示被偽造），收斂空白，限制長度 */
function cleanText_(v, max) {
  if (v === null || v === undefined || typeof v === 'object') return '';
  return String(v)
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** 只描述長相：型別；字串的話數字換成 9（最多 24 字） */
function shapeOf_(v) {
  if (typeof v !== 'string') return typeof v;
  return v.replace(/\d/g, '9').slice(0, 24);
}

/** 比對 token，花的時間不隨「前面幾個字對了」而改變（不洩漏時間差）。secret 空的一律不通過 */
function safeEqual(input, secret) {
  const x = String(input === null || input === undefined ? '' : input);
  const y = String(secret || '');
  let diff = x.length ^ y.length;
  for (let i = 0; i < y.length; i++) diff |= (x.charCodeAt(i) | 0) ^ y.charCodeAt(i);
  return y.length > 0 && diff === 0;
}
