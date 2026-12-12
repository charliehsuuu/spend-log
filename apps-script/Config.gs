/**
 * 設定。uid、資料庫網址放在「指令碼屬性」（Script Properties），不寫在程式裡、不進 GitHub：
 *   OWNER_UID        Firebase Authentication 裡 Charlie 的使用者 UID
 *   FIREBASE_DB_URL  https://spend-log-f511e-default-rtdb.asia-southeast1.firebasedatabase.app
 *   SHORTCUT_SECRET  Apple Pay 捷徑的 token（32 字元亂碼；換 token 時改這裡和捷徑）
 */
const CONFIG = {
  SENDER: 'bank.csc@inib.ctbcbank.com',
  SUBJECT: '消費成交回報',
  TRUSTED_DOMAIN: 'ctbcbank.com',
  LABEL_DONE: '已記帳',
  LABEL_FAILED: '記帳失敗',
  LABEL_SKIPPED: '記帳略過',
  LOOKBACK_DAYS: 60,
  MERGE_WINDOW_MIN: 10, // SPEC 第 6 節：Apple Pay 與 Email 時間差 10 分鐘內才合併
  MANUAL_MERGE_WINDOW_MIN: 3 * 24 * 60, // v10：用＋手動記的，跟通知信差 3 天內就合併（手動記的時間不一定準；2026/12/13 Charlie）
  MAX_RUN_MS: 5 * 60 * 1000, // Apps Script 單次上限 6 分鐘，留 1 分鐘緩衝
};

function getSettings_() {
  const props = PropertiesService.getScriptProperties();
  const uid = (props.getProperty('OWNER_UID') || '').trim();
  const db = (props.getProperty('FIREBASE_DB_URL') || '').trim().replace(/\/+$/, '');
  if (!uid || !db) throw new Error('指令碼屬性缺少 OWNER_UID 或 FIREBASE_DB_URL（專案設定 → 指令碼屬性）');
  if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9.-]*firebasedatabase\.app$|^https:\/\/[a-z0-9-]+\.firebaseio\.com$/.test(db)) {
    throw new Error('FIREBASE_DB_URL 格式不對：' + db);
  }
  return { uid, db };
}

/** 每小時都用同一個條件：固定只看近 60 天，第一次執行自然就是回補 60 天。 */
function buildGmailQuery_() {
  return [
    `from:${CONFIG.SENDER}`,
    `subject:${CONFIG.SUBJECT}`,
    `newer_than:${CONFIG.LOOKBACK_DAYS}d`,
    `-label:${CONFIG.LABEL_DONE}`,
    `-label:${CONFIG.LABEL_SKIPPED}`,
    `-label:${CONFIG.LABEL_FAILED}`,
  ].join(' ');
}
