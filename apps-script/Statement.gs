/**
 * 信用卡帳單匯入（SPEC 第 4.2 節）。
 * 帳單 PDF 有密碼，Apps Script 打不開，所以流程是：
 *   Claude 從 Gmail 下載 PDF → Charlie 在 Mac 上自己輸入密碼、另存一份沒密碼的 →
 *   Claude 用 tools/statements.py 讀出每筆消費、給 Charlie 確認 → 送到 doPost（action: 'statement'）。
 * 不重複記：
 *   - 同一份帳單重送：交易 ID 穩定，記過的有記號（/meta/statementRows）。
 *   - 通知信／Apple Pay／手動已經記過的同一筆消費：同一張卡、同金額，先配日期差 1 天內、再放寬到 3 天內 → 跳過（matchStatementRows）。
 * 這裡都是純函式，可在電腦上用 node 測試。
 */

/** 每家銀行的卡別：中信帳單有兩張卡，每一筆要帶 card；其他銀行固定一張 */
const STATEMENT_BANKS = {
  esun: { label: '玉山', card: 'esun' },
  fubon: { label: '富邦', card: 'fubon_card' },
  ctbc: { label: '中信', cards: ['0564', '3638'] },
};
const STATEMENT_MAX_ROWS = 200;

/** 32-bit FNV-1a 雜湊（8 位 16 進位）：只用來讓同一筆消費的 ID 每次都一樣，不是加密 */
function fnv1a8_(s) {
  let h = 0x811c9dc5;
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function isRealDate_(d) {
  const [y, m, dd] = String(d).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, dd));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === dd;
}

const dayNum_ = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;

/** 'YYYY-MM-DD' 加減天數 */
function shiftDay_(d, n) {
  return new Date((dayNum_(d) + n) * 86400000).toISOString().slice(0, 10);
}

/**
 * @param {Object} body  { bank: 'esun'|'fubon'|'ctbc', month: 'YYYY-MM', rows: [{ date: 'YYYY-MM-DD', amount: number, merchant: string, card?: '0564'|'3638' }] }
 *   date 用刷卡（消費）那天；amount 是台幣整數，退款是負數；中信每一筆要帶 card。
 * @return {{ok: true, bank: string, month: string, rows: {id, date, amount, merchant, card}[]} | {ok: false, reason: string}}
 *   ID = s_{卡別}_{日期}_{金額}_{店名雜湊}_{同樣這幾項的第幾筆}：同一份帳單重送，ID 都一樣。
 */
function parseStatementPayload(body) {
  const b = body && typeof body === 'object' ? body : {};
  const fail = (reason) => ({ ok: false, reason });
  const bank = Object.prototype.hasOwnProperty.call(STATEMENT_BANKS, b.bank) ? STATEMENT_BANKS[b.bank] : null;
  if (!bank) return fail('不支援的銀行');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(b.month))) return fail('帳單月份格式不對');
  if (!Array.isArray(b.rows) || !b.rows.length) return fail('沒有任何一筆');
  if (b.rows.length > STATEMENT_MAX_ROWS) return fail('筆數太多');

  const seen = {};
  const rows = [];
  for (let i = 0; i < b.rows.length; i++) {
    const r = b.rows[i] && typeof b.rows[i] === 'object' ? b.rows[i] : {};
    const date = String(r.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isRealDate_(date)) return fail(`第 ${i + 1} 筆日期不對`);
    const amount = typeof r.amount === 'number' ? Math.round(r.amount) : NaN;
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000000) return fail(`第 ${i + 1} 筆金額不對`);
    const merchant = cleanText_(r.merchant, 100);
    if (!merchant) return fail(`第 ${i + 1} 筆沒有店名`);
    const card = bank.cards ? (bank.cards.indexOf(String(r.card)) >= 0 ? String(r.card) : '') : bank.card;
    if (!card) return fail(`第 ${i + 1} 筆卡別不對`);
    // v21：amount 已含國外交易服務費時，fee 是其中的服務費（刷卡通知只有消費金額，比對要扣掉）
    const fee = r.fee === undefined ? 0 : r.fee;
    if (!Number.isInteger(fee) || fee < 0 || (fee > 0 && fee >= amount)) return fail(`第 ${i + 1} 筆服務費不對`);
    const base = `s_${card}_${date.replace(/-/g, '')}_${amount < 0 ? 'n' + -amount : amount}_${fnv1a8_(merchant)}`;
    const k = seen[base] || 0;
    seen[base] = k + 1;
    rows.push(Object.assign({ id: `${base}_${k}`, date, amount, merchant, card }, fee ? { fee } : {}));
  }
  return { ok: true, bank: b.bank, month: b.month, rows };
}

/**
 * 比對分兩輪：先配日期差 1 天內的；配不到的再放寬到 3 天內。
 * 網購的通知信是下單（授權）那天寄的，帳單的消費日是商店請款那天，可能晚兩三天
 * （2026/11 實例：網購通知信 11/1、帳單 11/3，舊規則只看 1 天，重複記了一筆）。
 * 先配 1 天內的，常見的同金額消費（捷運 30、60）才不會被放寬的那一輪搶走。
 */
const STATEMENT_MATCH_DAYS = [1, 3];

/** 帳單的卡跟既有交易的卡是不是同一張；v14：中信刷卡通知記的（卡 'ctbc'，還沒等到通知信）兩張中信卡都算 */
function statementCardMatch_(txnCard, rowCard) {
  if (String(txnCard) === String(rowCard)) return true;
  return txnCard === 'ctbc' && STATEMENT_BANKS.ctbc.cards.indexOf(String(rowCard)) >= 0;
}

/**
 * 帳單的每一筆，找 App 裡是不是已經有同一筆消費（通知信、Apple Pay、手動記的）：
 * 同一張卡、同金額，日期差見 STATEMENT_MATCH_DAYS；每筆既有交易只配一次，日期最接近的優先。
 * v21（2026/12/25 Charlie：重複記帳一定要修掉）：有國外交易服務費的（348＋5＝353），刷卡通知記的是 348，
 *   所以先用扣掉服務費的金額配完整份帳單，還配不到的才用含服務費的金額配（例：自己用＋記了總額）。
 * @param {{id, date, amount, card, fee?}[]} rows      parseStatementPayload 的 rows
 * @param {{id, date, amount, card, source}[]} existing  這段期間 App 裡的交易
 * @param {Object=} claimed  { 既有交易 id: true }：已經被其他期帳單配過的，不再拿來配（見 claimedTxnIds）
 * @return {{row: Object, match: string|null, diff: number|null}[]}  match = 配到的既有交易 id；diff = 日期差幾天
 */
function matchStatementRows(rows, existing, claimed) {
  const used = Object.create(null);
  Object.keys(claimed || {}).forEach((id) => { used[id] = true; });
  const pool = (existing || []).filter((t) => t && t.id && t.source !== 'recurring' && t.source !== 'statement');
  const out = rows.map((row) => ({ row, match: null, diff: null }));
  const pass = (maxDiff, gross) => {
    out.forEach((o) => {
      if (o.match || (gross && !o.row.fee)) return;
      const want = gross ? o.row.amount : o.row.amount - (o.row.fee || 0);
      let best = null;
      let bestDiff = Infinity;
      pool.forEach((t) => {
        if (used[t.id] || !statementCardMatch_(t.card, o.row.card) || Math.round(Number(t.amount)) !== want) return;
        const diff = Math.abs(dayNum_(String(t.date).slice(0, 10)) - dayNum_(o.row.date));
        if (diff <= maxDiff && diff < bestDiff) {
          best = t;
          bestDiff = diff;
        }
      });
      if (best) {
        used[best.id] = true;
        o.match = best.id;
        o.diff = bestDiff;
      }
    });
  };
  STATEMENT_MATCH_DAYS.forEach((d) => pass(d, false));
  STATEMENT_MATCH_DAYS.forEach((d) => pass(d, true));
  return out;
}

/**
 * 已經被「其他」帳單配過的既有交易 id（/meta/statementRows 裡 帳單列 id → 配到的交易 id）。
 * 放寬到 3 天後，前後兩期帳單比較可能配到同一筆通知信，所以配過的就不再用。
 * 這份帳單自己的列不算（同一份帳單重跑時，還是可以配回原本那筆）。
 * @param {Object=} statementRows  /meta/statementRows
 * @param {{id}[]} ownRows         這份帳單的 rows
 * @return {Object}  { 交易 id: true }
 */
function claimedTxnIds(statementRows, ownRows) {
  const own = {};
  (ownRows || []).forEach((r) => { own[r.id] = true; });
  const claimed = {};
  Object.keys(statementRows || {}).forEach((k) => {
    const v = statementRows[k];
    if (!own[k] && typeof v === 'string' && v) claimed[v] = true;
  });
  return claimed;
}

/** v21：配到的那筆金額不含國外交易服務費 → 改成帳單的實際金額（含服務費）；其他情況金額不動 */
function statementFeePatch(txn, row) {
  if (!txn || !row.fee || Math.round(Number(txn.amount)) !== row.amount - row.fee) return {};
  return { amount: row.amount };
}

/** 帳單的一筆 → 要寫進 Firebase 的交易（createdAt 由呼叫端加） */
function statementTxn(month, row, category, displayName) {
  return {
    date: `${row.date}T12:00`,
    amount: row.amount,
    merchant: displayName || row.merchant,
    merchantRaw: row.merchant,
    category,
    card: row.card,
    source: 'statement',
    storeType: '',
    txnType: '',
    note: '',
    merged: false,
    statementMonth: month,
  };
}

/** 帳單店名的顯示名稱（PrivateRules.gs 的 MERCHANT_ALIASES；沒有就用原名） */
function aliasName(raw) {
  const map = typeof MERCHANT_ALIASES !== 'undefined' ? MERCHANT_ALIASES : {};
  return Object.prototype.hasOwnProperty.call(map, raw) ? map[raw] : raw;
}
