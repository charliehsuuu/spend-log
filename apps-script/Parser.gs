/**
 * 解析中信「信用卡消費成交回報」HTML（已依 charset 解碼成字串）。
 * 純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 *
 * 表格每列 6 格：卡別｜末四碼｜消費日｜消費金額｜商店名稱｜商店類型│交易類型
 * 格子內以 <br> 換行；部分 <td 後面直接黏著 style=（<tdstyle=），所以不能只認 <td>。
 *
 * @param {string} html
 * @return {{rows: Array<{cardName:string,last4:string,date:string,amount:number,merchant:string,storeType:string,txnType:string}>, errors: string[]}}
 */
function parseCtbcHtml(html) {
  const rows = [];
  const errors = [];
  const text = String(html || '');
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr;
  while ((tr = trRe.exec(text))) {
    const cells = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let td;
    while ((td = tdRe.exec(tr[1]))) cells.push(cellLines_(td[1]));
    if (cells.length !== 6 || !/^\d{4}$/.test((cells[1] || [])[0] || '')) continue; // 不是交易列（標題列、外框表格）
    const n = rows.length + errors.length + 1;
    const date = parseCtbcDate_(cells[2].join(' '));
    const amountText = cells[3].join(' ');
    const amount = parseAmount_(amountText);
    const typeLines = cells[5];
    let storeType = '';
    let txnType = '';
    if (typeLines.length >= 2) {
      storeType = typeLines[0];
      txnType = typeLines.slice(1).join(' ');
    } else if (typeLines.length === 1) {
      if (CTBC_TXN_TYPES_.indexOf(typeLines[0]) >= 0) txnType = typeLines[0];
      else storeType = typeLines[0];
    }
    if (!date) { errors.push(`第 ${n} 列消費日無法辨識`); continue; }
    if (!Number.isFinite(amount) || amount === 0) { errors.push(`第 ${n} 列金額無法辨識`); continue; }
    const refund = /退/.test(txnType) || /退/.test(amountText);
    rows.push({
      cardName: cells[0].join(''),
      last4: cells[1][0],
      date,
      amount: refund && amount > 0 ? -amount : amount,
      merchant: cells[4].join(' ').trim(),
      storeType,
      txnType,
    });
  }
  return { rows, errors };
}

const CTBC_TXN_TYPES_ = ['實體卡交易', '非實體卡交易', '行動支付'];

/** 格子 HTML → 各行文字（<br> 換行、去標籤、解 HTML entity、去空白行） */
function cellLines_(cellHtml) {
  return decodeEntities_(String(cellHtml)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ''))
    .split('\n')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function decodeEntities_(s) {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/gi, '&');
}

/** 「2026/11/26 08:50」→「2026-11-26T08:50」（台灣時間，分鐘精度）；認不出回傳空字串 */
function parseCtbcDate_(s) {
  const m = String(s).match(/(\d{4})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\D+(\d{1,2})\s*:\s*(\d{2})/);
  if (!m) return '';
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return '';
  const p = (x) => String(x).padStart(2, '0');
  return `${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}`;
}

/** 「$1,200 元」→ 1200；有負號（- − －）或「退」→ 負數；認不出回傳 NaN */
function parseAmount_(s) {
  const str = String(s);
  const digits = str.replace(/[^\d.]/g, '');
  if (!/\d/.test(digits)) return NaN;
  const n = Math.round(Number(digits));
  if (!Number.isFinite(n)) return NaN;
  return /[-−－]|退/.test(str) ? -n : n;
}
