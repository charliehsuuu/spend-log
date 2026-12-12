/**
 * Apple Pay ＋ Email 去重合併（SPEC 第 6 節）。純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 */

/** 'YYYY-MM-DDTHH:mm' → 分鐘數（兩邊都是台灣時間，只拿來算差距）；認不出回 NaN */
function minutesOf(s) {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000;
}

/** 時間字串加減分鐘（跨日、跨月、跨年都正確） */
function shiftMinutes(s, delta) {
  const t = minutesOf(s);
  if (!Number.isFinite(t)) return '';
  const d = new Date((t + delta) * 60000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * 找可以合併的交易：來源 = wantSource、尚未合併、同一張卡、同金額、時間差 ≤ windowMin。
 * 多筆符合取時間最近的；usedIds 裡的不再用（同一批次每筆候選只能用一次）；卡別不明的不合併。
 * @param {{date: string, amount: number, card: string}} target
 * @param {Array<Object>} candidates  每筆要有 id
 * @return {Object|null}
 */
function findMergeCandidate(target, candidates, wantSource, windowMin, usedIds) {
  if (!target || !target.card || target.card === 'unknown') return null;
  const t = minutesOf(target.date);
  if (!Number.isFinite(t)) return null;
  let best = null;
  let bestGap = Infinity;
  for (const c of candidates || []) {
    if (!c || c.source !== wantSource || c.merged === true) continue;
    if (usedIds && usedIds[c.id]) continue;
    if (!c.card || c.card === 'unknown' || String(c.card) !== String(target.card)) continue;
    if (Math.round(Number(c.amount)) !== Math.round(Number(target.amount))) continue;
    const gap = Math.abs(minutesOf(c.date) - t);
    if (!(gap <= windowMin)) continue;
    if (gap < bestGap) {
      best = c;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * 信件列併進既有的 Apple Pay 交易：店名保留 Apple Pay 的，補上銀行資訊。
 * 分類原本是「其他」才換成 reclassified（Apple Pay 店名＋銀行商店類型重新分類的結果）。
 */
function mergePatchForApplePay(applePayTxn, emailRow, emailMsgId, reclassified) {
  const patch = {
    storeType: emailRow.storeType || '',
    txnType: emailRow.txnType || '',
    emailMsgId,
    emailMerchant: emailRow.merchant || '',
    merged: true,
  };
  if (applePayTxn.category === '其他' && reclassified && reclassified !== '其他') patch.category = reclassified;
  return patch;
}

/**
 * v10（2026/12/13 Charlie）：信件列併進用＋手動記的交易（同卡、同金額、3 天內）。
 * 手動記的店名、分類（例如福委墊款）、備註、已請款都照舊，只補上銀行的資訊。
 */
function mergePatchForManual(manualTxn, emailRow, emailMsgId) {
  return {
    storeType: emailRow.storeType || '',
    txnType: emailRow.txnType || '',
    emailMsgId,
    emailMerchant: emailRow.merchant || '',
    merged: true,
  };
}

/**
 * Apple Pay 晚到、併進既有的 Email 交易：店名換成 Apple Pay 的，銀行店名移到 emailMerchant。
 */
function mergePatchForEmail(emailTxn, applePayTxn, reclassified) {
  const patch = {
    merchant: applePayTxn.merchant,
    merchantRaw: applePayTxn.merchant,
    emailMerchant: emailTxn.merchantRaw || emailTxn.merchant || '',
    merged: true,
  };
  if (emailTxn.category === '其他' && reclassified && reclassified !== '其他') patch.category = reclassified;
  return patch;
}
