/**
 * Apple Pay ＋ Email 去重合併（SPEC 第 6 節）。純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 */

/** 'YYYY-MM-DDTHH:mm' → 分鐘數（兩邊都是台灣時間，只拿來算差距）；認不出回 NaN */
function minutesOf(s) {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000;
}

/** 銀行寫的時間：捷運改記到搭車那天時，原本的入帳時間留在 bankDate（v23），跟通知信、帳單比對都用這個 */
const bankDateOf = (t) => (t && t.bankDate) || (t && t.date) || '';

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
    const gap = Math.abs(minutesOf(bankDateOf(c)) - t);
    if (!(gap <= windowMin)) continue;
    if (gap < bestGap) {
      best = c;
      bestGap = gap;
    }
  }
  return best;
}

/** 銀行寫的店名看得出是哪一家嗎？（遮住的「連支＊餐廳」、「暫無商店資訊」、只寫 LINE Pay 的不算） */
function bankNameUseful(name) {
  const s = String(name || '').normalize('NFKC').trim();
  return !!s && !/[＊*]/.test(s) && !/暫無商店資訊/.test(s) && !/^line\s*pay$/i.test(s);
}

/**
 * 兩個店名要顯示哪一個：銀行寫了中文店名、Apple Pay 只有英文（Show Ba、President）→ 用銀行的。
 * 銀行寫的是公司登記名稱（例：Mos → 安心食品服務股份有限公）反而更難懂 → 保留 Apple Pay 的（分類照樣參考）。
 */
function preferBankName(applePayName, bankName) {
  const zh = /[\u4e00-\u9fff]/;
  return bankNameUseful(bankName) && !/有限公/.test(bankName) && zh.test(bankName) && !zh.test(String(applePayName || ''));
}

/**
 * v19：Apple Pay 和銀行的店名都拿來分類，取比較可靠的（自訂規則 > 關鍵字 > 商店類型）；一樣可靠用銀行的。
 * 回傳格式跟 classifyTxn 一樣。
 */
function classifyMerged(applePayName, bankName, storeType, userRules, defaultKeywords) {
  const rank = { user: 3, default: 2, storeType: 1, none: 0 };
  const a = classifyTxn(applePayName, storeType, userRules, defaultKeywords);
  if (!bankNameUseful(bankName)) return a;
  const b = classifyTxn(bankName, storeType, userRules, defaultKeywords);
  return rank[a.by] > rank[b.by] ? a : b;
}

/**
 * v20（2026/12/25 Charlie）：可以自動換分類嗎？原本是「其他」、而且不是 Charlie 在 App 自己選的（catManual）。
 */
function canReclassify(txn) {
  return txn.category === '其他' && txn.catManual !== true;
}

/**
 * 信件列併進既有的 Apple Pay 交易：補上銀行資訊。
 * 店名保留 Apple Pay 的；銀行有中文店名、Apple Pay 只有英文時改用銀行的（v19），在 App 改過店名的不動。
 * 分類原本是「其他」才換成 reclassified（classifyMerged 的結果）。
 */
function mergePatchForApplePay(applePayTxn, emailRow, emailMsgId, reclassified) {
  const patch = {
    storeType: emailRow.storeType || '',
    txnType: emailRow.txnType || '',
    emailMsgId,
    emailMerchant: emailRow.merchant || '',
    merged: true,
  };
  if (applePayTxn.merchant === applePayTxn.merchantRaw && preferBankName(applePayTxn.merchant, emailRow.merchant)) patch.merchant = emailRow.merchant;
  if (canReclassify(applePayTxn) && reclassified && reclassified !== '其他') patch.category = reclassified;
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
 * 銀行有中文店名、Apple Pay 只有英文 → 顯示銀行的（v19，跟 mergePatchForApplePay 一致）。
 */
function mergePatchForEmail(emailTxn, applePayTxn, reclassified) {
  const bankName = emailTxn.merchantRaw || emailTxn.merchant || '';
  const patch = {
    merchant: preferBankName(applePayTxn.merchant, bankName) ? bankName : applePayTxn.merchant,
    merchantRaw: applePayTxn.merchant,
    emailMerchant: bankName,
    merged: true,
  };
  if (canReclassify(emailTxn) && reclassified && reclassified !== '其他') patch.category = reclassified;
  return patch;
}
