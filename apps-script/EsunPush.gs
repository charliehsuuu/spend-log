/**
 * 玉山推播記帳（Apps Script v13，2026/12/19 Charlie）。純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 * iPhone 捷徑「收到玉山銀行的通知時」把通知文字 POST 過來，例如「信用卡消費 212元通知」。
 * 推播只有金額、沒有店名：先記「玉山卡、金額、收到的時間」，店名之後由 Gmail 或玉山帳單補。
 */

const ESUN_PUSH_DUP_MIN = 2; // 同金額 2 分鐘內又來一次 → 當成同一則通知重送
const ESUN_PUSH_MANUAL_MIN = 24 * 60; // 用＋記過的玉山卡（同金額、差 1 天內）→ 不再新增
const ESUN_PUSH_BACKFILL_DAYS = 7; // 補記（body.date）最多往前 7 天

/**
 * @param {Object} body  捷徑 POST 的 JSON：{ token, action: 'esun_push', text, date? }
 *   也接受直接沿用 Apple Pay 捷徑的欄位（merchant／amount／card 其中一個放通知內容），見 looksLikeEsunPush
 *   date 只給補記用（'YYYY-MM-DDTHH:mm'，不能是未來、最多往前 7 天）；捷徑不傳
 * @param {string} now  Apps Script 收到資料的時間 'YYYY-MM-DDTHH:mm'（台灣時間）
 * @return {{ok: true, txnId: string, txn: Object} | {ok: false, reason: string, shape: Object}}
 *   shape 只描述通知文字的長相（數字換成 9），寫 log 用，不含金額
 */
function parseEsunPush(body, now) {
  const b = body && typeof body === 'object' ? body : {};
  const text = esunPushText_(b);
  const shape = { text: text.replace(/\d/g, '9').slice(0, 40), date: typeof b.date };
  const fail = (reason) => ({ ok: false, reason, shape });

  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(now))) return fail('時間格式不對');
  if (!text) return fail('沒有通知內容');
  if (!/信用卡/.test(text) || !/消費/.test(text)) return fail('不是信用卡消費通知');
  if (/退款|退貨|取消|沖正|撤銷/.test(text)) return fail('退款或取消的通知不記');

  const m = text.match(/消費\s*(?:新[臺台]幣|NT\$?|NTD|TWD|\$)?\s*([\d,]+(?:\.\d+)?)\s*元/i);
  if (!m) {
    if (/[A-Z]{3}|美元|美金|日圓|日幣|外幣|€|¥|£/.test(text)) return fail('外幣消費，等玉山帳單入帳');
    return fail('看不懂通知裡的金額');
  }
  const num = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(num) || num <= 0) return fail('金額無法辨識');
  if (num !== Math.floor(num)) return fail('金額有小數，可能是外幣，等玉山帳單入帳');
  if (num > 1000000) return fail('金額超出範圍');

  let date = now;
  if (b.date !== undefined && b.date !== null && b.date !== '') {
    date = String(b.date);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(date)) return fail('補記時間格式不對');
    const gap = minutesOf(now) - minutesOf(date);
    if (!(gap >= 0)) return fail('補記時間不能是未來');
    if (gap > ESUN_PUSH_BACKFILL_DAYS * 24 * 60) return fail('補記最多往前 7 天');
  }

  return {
    ok: true,
    txnId: `p_${date.replace(/[-T:]/g, '')}_${num}`,
    txn: {
      date,
      amount: num,
      merchant: '',
      merchantRaw: '',
      category: '其他',
      card: 'esun',
      source: 'push',
      storeType: '',
      txnType: '',
      note: '',
      merged: false,
    },
  };
}

/**
 * 沒有寫 action、但欄位裡有「信用卡消費」→ 是玉山推播（沿用 Apple Pay 捷徑的欄位送來）。
 * Apple Pay 的店名、金額、卡名不會出現「信用卡消費」這幾個字。
 */
function looksLikeEsunPush(body) {
  return /信用卡消費/.test(esunPushText_(body));
}

/** 從 text（優先）或 merchant／amount／card 取出通知文字；欄位是物件（捷徑的「通知」）就把裡面的文字接起來 */
function esunPushText_(body) {
  const b = body && typeof body === 'object' ? body : {};
  const pick = ['text', 'merchant', 'amount', 'card']
    .map((k) => flattenPushValue_(b[k], 0))
    .find((s) => /消費/.test(s));
  const any = pick || flattenPushValue_(b.text, 0);
  return cleanText_(any, 300);
}

function flattenPushValue_(v, depth) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (typeof v !== 'object' || depth > 2) return '';
  const vals = Array.isArray(v) ? v : Object.keys(v).map((k) => v[k]);
  return vals.map((x) => flattenPushValue_(x, depth + 1)).filter(Boolean).join(' ');
}

/**
 * 寫入前的判斷（純函式）：
 * - duplicate：同金額的玉山推播 2 分鐘內已經記過（同一則通知重送）
 * - applepay（v22）：Apple Pay 捷徑已經記了同一筆（同金額、10 分鐘內、還沒被別則通知配過）→ 不新增
 * - manual：用＋記過的玉山卡、同金額、差 1 天內、還沒被配過 → 不新增
 * - create：新增
 * @param {Object} txn  parseEsunPush 的 txn
 * @param {Array<Object>} candidates  前後 1 天的交易（每筆要有 id）
 * @param {Object=} usedManual  已經被別則推播配過的手動交易 id（/meta/pushMatched 的值）
 * @return {{result: 'duplicate'|'applepay'|'manual'|'create', id?: string}}
 */
function decideEsunPush(txn, candidates, usedManual) {
  const dup = findMergeCandidate(txn, candidates, 'push', ESUN_PUSH_DUP_MIN);
  if (dup) return { result: 'duplicate', id: dup.id };
  // id 是 p_ 開頭的 Apple Pay 筆 = 已經跟另一則通知合併過；只有 2 分鐘內的才當成同一則重送
  const free = (candidates || []).filter((c) => c && (!/^p_/.test(c.id)
    || Math.abs(minutesOf(c.date) - minutesOf(txn.date)) <= ESUN_PUSH_DUP_MIN));
  const ap = findPushMatch_(txn, free, ['applepay'], PUSH_SAME_MIN, usedManual);
  if (ap) return { result: 'applepay', id: ap.id };
  const manual = findMergeCandidate(txn, candidates, 'manual', ESUN_PUSH_MANUAL_MIN, usedManual);
  if (manual) return { result: 'manual', id: manual.id };
  return { result: 'create' };
}
