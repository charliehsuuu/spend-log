/**
 * 設定與檢查用的函式。在 Apps Script 編輯器上方的函式選單依序選擇、按「執行」。
 * （名稱結尾是 _ 的函式不會出現在選單裡。）
 */

/** 第 1 步：SPEC 第 2 節【待確認】的最小測試——寫一筆測試資料到 Firebase、讀回來、再刪掉 */
function step1_testFirebaseWrite() {
  const { uid } = getSettings_();
  const path = `users/${uid}/meta/connectionTest`;
  const stamp = new Date().toISOString();
  fbPut_(path, { at: stamp, from: 'apps-script' });
  const back = fbGet_(path);
  fbDelete_(path);
  const gone = fbGet_(path) === null;
  const ok = !!back && back.at === stamp && gone;
  console.log(ok
    ? '✅ 成功：Apps Script 可以寫入、讀回、刪除 Firebase 資料'
    : '❌ 結果不如預期：' + JSON.stringify({ readBack: back, deleted: gone }));
  return ok;
}

/** 第 2 步：試跑——讀信、驗證寄件者、解析、分類，只統計，不寫入 Firebase、不貼標籤 */
function step2_dryRun() {
  return runImport_({ dryRun: true });
}

/** 第 3 步：正式匯入（第一次會把近 60 天的信全部補進來） */
function step3_importNow() {
  return importFromGmail();
}

/** 第 4 步：建立「每小時自動執行 importFromGmail」（重複執行不會建出兩個） */
function step4_installHourlyTrigger() {
  removeImportTriggers_();
  ScriptApp.newTrigger('importFromGmail').timeBased().everyHours(1).create();
  console.log('✅ 已建立每小時自動匯入');
}

/**
 * 第 5 步（第 3 階段）：模擬捷徑送來一筆 Apple Pay 交易，確認會寫入、重送不重複，最後刪掉測試資料。
 * 用「卡別不明」的測試卡，不會跟任何真實交易合併。
 */
function step5_testApplePayFlow() {
  const { uid } = getSettings_();
  const parsed = parseApplePayPayload({ merchant: '【測試】Apple Pay 連線測試', amount: 'NT$1', card: '測試卡' }, taipeiNow_());
  if (!parsed.ok) throw new Error('解析失敗：' + parsed.reason);
  const path = `users/${uid}/txns/${parsed.txnId}`;
  const first = saveApplePayTxn_(parsed);
  const saved = fbGet_(path);
  const second = saveApplePayTxn_(parsed);
  // 合併要用的「依時間範圍查交易」也要能用（每小時的 Gmail 匯入會用到）
  const around = fbTxnsBetween_(uid, shiftMinutes(parsed.txn.date, -10), shiftMinutes(parsed.txn.date, 10));
  const found = around.some((t) => t.id === parsed.txnId);
  fbDelete_(path);
  const gone = fbGet_(path) === null;
  const ok = first.result === 'created' && !!saved && saved.source === 'applepay' && saved.card === 'unknown'
    && saved.cardName === '測試卡' && saved.amount === 1 && second.result === 'duplicate' && found && gone;
  console.log(ok
    ? '✅ 成功：Apple Pay 交易可以寫入、重送不會重複、依時間查得到，測試資料已刪除'
    : '❌ 結果不如預期：' + JSON.stringify({ first: first.result, second: second.result, saved: !!saved, foundByTime: found, deleted: gone }));
  return ok;
}

/** 第 6 步（第 3.5 階段）：列出每項固定支出下一次自動記帳的日期（只讀，不寫入） */
function step6_checkRecurring() {
  const { uid } = getSettings_();
  const items = fbGet_(`users/${uid}/recurring`) || {};
  const today = taipeiNow_().slice(0, 10);
  const lines = Object.keys(items).map((id) => {
    const r = normalizeRecurring(id, items[id]);
    if (!r) return `・${id}：停用或資料不完整，不會自動記`;
    let ym = r.startMonth > today.slice(0, 7) ? r.startMonth : today.slice(0, 7);
    let due = recurringDueDate(r.day, ym);
    if (due < today) due = recurringDueDate(r.day, shiftMonthYm_(ym, 1));
    return `・${r.name} ${r.amount} 元（${r.category}）→ 下一次 ${due}`;
  });
  console.log(lines.length ? '固定支出：\n' + lines.join('\n') : '還沒有任何固定支出');
  return lines;
}

function shiftMonthYm_(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + delta;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

/**
 * 第 7 步（第 3.5 階段）：補記固定支出 2026/09 起、到各項目開始自動記的前一個月（2026/12/01 Charlie 要補 9～11 月）。
 * 金額、日期照 Firebase 裡的設定；記過的不會重複。
 */
function step7_backfillRecurring() {
  const { uid } = getSettings_();
  const items = fbGet_(`users/${uid}/recurring`) || {};
  const done = fbGet_(`users/${uid}/meta/recurringDone`) || {};
  const list = recurringBackfill(items, '2026-09', taipeiNow_().slice(0, 10), done);
  if (!list.length) {
    console.log('沒有需要補記的固定支出');
    return 0;
  }
  const updates = {};
  list.forEach((d) => {
    updates[`txns/${d.txnId}`] = Object.assign({}, d.txn, { createdAt: { '.sv': 'timestamp' } });
    updates[`meta/recurringDone/${d.key}`] = true;
  });
  fbPatch_(`users/${uid}`, updates);
  console.log(`✅ 已補記 ${list.length} 筆：` + list.map((d) => `${d.txn.date.slice(0, 10)} ${d.txn.merchant}`).join('、'));
  return list.length;
}

/**
 * 第 8 步：已經匯入的帳單交易，套用店名對照（MERCHANT_ALIASES）。
 * 只改店名還沒被手動改過的；分類是「其他」的順便重新分類。
 */
function step8_applyMerchantAliases() {
  const { uid } = getSettings_();
  const userRules = loadUserRules_(uid);
  const list = fbTxnsBetween_(uid, '2026-01-01T00:00', '2027-12-31T23:59');
  const updates = {};
  let n = 0;
  list.forEach((t) => {
    if (t.source !== 'statement' || t.merchant !== t.merchantRaw) return;
    const name = aliasName(t.merchantRaw);
    if (name === t.merchantRaw) return;
    updates[`txns/${t.id}/merchant`] = name;
    if (t.category === '其他') updates[`txns/${t.id}/category`] = classifyTxn(name, '', userRules).category;
    n++;
  });
  if (n) fbPatch_(`users/${uid}`, updates);
  console.log(`已套用店名對照 ${n} 筆`);
  return n;
}

/** 停用自動匯入 */
function stopHourlyTrigger() {
  const n = removeImportTriggers_();
  console.log(`已移除 ${n} 個自動匯入觸發器`);
}

function removeImportTriggers_() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach((t) => {
    if (t.getHandlerFunction() === 'importFromGmail') {
      ScriptApp.deleteTrigger(t);
      n++;
    }
  });
  return n;
}
