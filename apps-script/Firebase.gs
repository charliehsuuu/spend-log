/**
 * Firebase Realtime Database REST API。
 * 授權：ScriptApp.getOAuthToken()（appsscript.json 宣告 firebase.database + userinfo.email），
 * 放在 Authorization 標頭，不放網址，避免 token 出現在 log。
 */
function fbRequest_(method, path, payload) {
  const { db } = getSettings_();
  const url = `${db}/${path}.json`;
  const options = {
    method,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true,
  };
  if (payload !== undefined) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }
  const res = UrlFetchApp.fetch(url, options);
  const code = res.getResponseCode();
  const text = res.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error(`Firebase ${method.toUpperCase()} /${path} 失敗：HTTP ${code} ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) : null;
}

const fbGet_ = (path) => fbRequest_('get', path);
const fbPut_ = (path, data) => fbRequest_('put', path, data);
const fbPatch_ = (path, data) => fbRequest_('patch', path, data);
const fbDelete_ = (path) => fbRequest_('delete', path);

/** 只問「存不存在」，不下載內容 */
function fbExists_(path) {
  const { db } = getSettings_();
  const res = UrlFetchApp.fetch(`${db}/${path}.json?shallow=true`, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error(`Firebase 檢查 /${path} 失敗：HTTP ${res.getResponseCode()}`);
  return res.getContentText() !== 'null';
}
