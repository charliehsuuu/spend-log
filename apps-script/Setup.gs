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
