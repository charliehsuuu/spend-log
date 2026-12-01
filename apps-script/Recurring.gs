/**
 * 固定支出（SPEC 第 3.5 節）：例如每月月底固定金額的房貸。
 * - 清單放在 Firebase /users/{uid}/recurring/{id}，在記帳 App「設定 → 固定支出」新增、修改、刪除。
 *   { name, amount, day: 1–31 或 'end'（月底）, category, card, startMonth: 'YYYY-MM', active }
 * - 每小時的 importFromGmail 會順便呼叫 runRecurring_()：到了入帳日、還沒記過的，就記一筆。
 * - 同一項目同一個月只記一次：記號放 /meta/recurringDone/{id}_{YYYYMM}，所以交易被刪掉也不會再補回來。
 * - 漏跑時（例如 Google 停機）會補上個月的；不會補 startMonth 之前的月份。
 * 上半部是純函式（可在電腦上用 node 測試），runRecurring_ 才會讀寫 Firebase。
 */

const RECURRING_CARDS = ['cash', '0564', '3638', 'esun', 'fubon', 'fubon_card'];

/** 'YYYY-MM' 這個月有幾天 */
function lastDayOfMonth(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 'YYYY-MM' 的上個月 */
function prevMonth(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  const t = y * 12 + (m - 1) - 1;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

/** 某個月的入帳日 'YYYY-MM-DD'；day 是 1–31 或 'end'，超過當月天數就用最後一天（例：31 號在 2 月 → 2/28） */
function recurringDueDate(day, ym) {
  const last = lastDayOfMonth(ym);
  const d = day === 'end' ? last : Math.min(last, Math.max(1, Math.floor(Number(day)) || 1));
  return `${ym}-${String(d).padStart(2, '0')}`;
}

/** 檢查一筆固定支出設定；停用或資料不完整回 null */
function normalizeRecurring(id, r) {
  if (!r || typeof r !== 'object' || r.active === false) return null;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) return null;
  const name = cleanText_(r.name, 40);
  const amount = Math.round(Number(r.amount));
  const day = r.day === 'end' ? 'end' : Math.floor(Number(r.day));
  const startMonth = String(r.startMonth || '');
  if (!name || !Number.isFinite(amount) || amount <= 0 || amount > 10000000) return null;
  if (day !== 'end' && !(day >= 1 && day <= 31)) return null;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth)) return null;
  return {
    id: String(id),
    name,
    amount,
    day,
    category: CATEGORY_LIST.indexOf(r.category) >= 0 ? r.category : '其他',
    card: RECURRING_CARDS.indexOf(r.card) >= 0 ? r.card : 'cash',
    startMonth,
  };
}

/**
 * 現在該記、還沒記的固定支出（檢查本月和上個月）。
 * @param {Object} items  /recurring 的內容 {id: {...}}
 * @param {string} today  'YYYY-MM-DD'（台灣時間）
 * @param {Object} done   /meta/recurringDone 的內容 {`${id}_${YYYYMM}`: true}
 * @return {{key: string, txnId: string, txn: Object}[]}
 */
function recurringDue(items, today, done) {
  const out = [];
  const ym = String(today).slice(0, 7);
  Object.keys(items || {}).forEach((id) => {
    const r = normalizeRecurring(id, items[id]);
    if (!r) return;
    [prevMonth(ym), ym].forEach((m) => {
      if (m < r.startMonth) return;
      const d = recurringEntry_(r, m, today, done);
      if (d) out.push(d);
    });
  });
  return out;
}

/**
 * 補記 startMonth 之前的月份（例：設定從 12 月開始，但想補 9～11 月）。
 * 從 fromMonth 補到 startMonth 的前一個月，日期還沒到的、記過的都跳過。
 */
function recurringBackfill(items, fromMonth, today, done) {
  const out = [];
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(fromMonth))) return out;
  Object.keys(items || {}).forEach((id) => {
    const r = normalizeRecurring(id, items[id]);
    if (!r) return;
    for (let m = fromMonth; m < r.startMonth; m = nextMonth_(m)) {
      const d = recurringEntry_(r, m, today, done);
      if (d) out.push(d);
    }
  });
  return out;
}

function nextMonth_(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** 某項固定支出在某個月要記的那一筆；日期還沒到或已經記過 → null */
function recurringEntry_(r, m, today, done) {
  const due = recurringDueDate(r.day, m);
  if (due > today) return null;
  const key = `${r.id}_${m.replace('-', '')}`;
  if (done && done[key]) return null;
  return {
    key,
    txnId: `r_${key}`,
    txn: {
      date: `${due}T12:00`,
      amount: r.amount,
      merchant: r.name,
      merchantRaw: r.name,
      category: r.category,
      card: r.card,
      source: 'recurring',
      storeType: '',
      txnType: '',
      note: '',
      merged: false,
      recurringId: r.id,
    },
  };
}

/** 由 importFromGmail 每小時呼叫（已經拿到 script lock）。回傳這次記了幾筆。 */
function runRecurring_() {
  const { uid } = getSettings_();
  const items = fbGet_(`users/${uid}/recurring`);
  if (!items) return 0;
  const done = fbGet_(`users/${uid}/meta/recurringDone`) || {};
  const due = recurringDue(items, taipeiNow_().slice(0, 10), done);
  if (!due.length) return 0;
  const updates = {};
  due.forEach((d) => {
    updates[`txns/${d.txnId}`] = Object.assign({}, d.txn, { createdAt: { '.sv': 'timestamp' } });
    updates[`meta/recurringDone/${d.key}`] = true;
  });
  fbPatch_(`users/${uid}`, updates); // 一次寫入，不會只寫一半
  console.log(JSON.stringify({ event: 'recurring_saved', count: due.length }));
  return due.length;
}
