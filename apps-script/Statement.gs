/**
 * 信用卡帳單匯入（SPEC 第 4.2 節）。
 * 玉山帳單 PDF 有密碼，Apps Script 打不開，所以流程是：
 *   Claude 從 Gmail 下載 PDF → Charlie 在 Mac 上自己輸入密碼、另存一份沒密碼的 →
 *   Claude 用 tools/esun_statement.py 讀出每筆消費、給 Charlie 確認 → 送到 doPost（action: 'statement'）。
 * 這裡只檢查資料、產生穩定的交易 ID。純函式，可在電腦上用 node 測試。
 */

const STATEMENT_BANKS = { esun: { card: 'esun', label: '玉山' } };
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

/**
 * @param {Object} body  { bank: 'esun', month: 'YYYY-MM', rows: [{ date: 'YYYY-MM-DD', amount: number, merchant: string }] }
 *   amount 是台幣整數；退款是負數。
 * @return {{ok: true, bank: string, month: string, rows: {id: string, date: string, amount: number, merchant: string}[]} | {ok: false, reason: string}}
 *   ID = s_{銀行}_{日期}_{金額}_{店名雜湊}_{同樣三項的第幾筆}：同一份帳單重送，ID 都一樣，不會重複記。
 */
function parseStatementPayload(body) {
  const b = body && typeof body === 'object' ? body : {};
  const fail = (reason) => ({ ok: false, reason });
  if (!Object.prototype.hasOwnProperty.call(STATEMENT_BANKS, b.bank)) return fail('不支援的銀行');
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
    const base = `s_${b.bank}_${date.replace(/-/g, '')}_${amount < 0 ? 'n' + -amount : amount}_${fnv1a8_(merchant)}`;
    const k = seen[base] || 0;
    seen[base] = k + 1;
    rows.push({ id: `${base}_${k}`, date, amount, merchant });
  }
  return { ok: true, bank: b.bank, month: b.month, rows };
}

/** 帳單的一筆 → 要寫進 Firebase 的交易（createdAt 由呼叫端加） */
function statementTxn(bank, month, row, category) {
  return {
    date: `${row.date}T12:00`,
    amount: row.amount,
    merchant: row.merchant,
    merchantRaw: row.merchant,
    category,
    card: STATEMENT_BANKS[bank].card,
    source: 'statement',
    storeType: '',
    txnType: '',
    note: '',
    merged: false,
    statementMonth: month,
  };
}
