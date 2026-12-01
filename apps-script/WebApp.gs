/**
 * Apple Pay 捷徑的接收端（SPEC 第 5 節）。部署成網頁應用程式：以 Charlie 身分執行、存取權「所有人」。
 * - 擋人靠 SHORTCUT_SECRET（指令碼屬性）；這支程式不碰 Gmail，只寫 Firebase。
 * - Apps Script 網頁應用程式無法設定 HTTP 狀態碼：成功失敗都回 200，用 {ok, message} 區分。
 *   成功的 message 以「已記帳」開頭，捷徑用「不包含『已記帳』」判斷失敗並跳通知。
 * - log 只記事件和原因，不記 token、店名、金額。
 */
function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    console.warn(JSON.stringify({ event: 'applepay_bad_json' }));
    return jsonReply_({ ok: false, message: '記帳失敗：資料格式不對' });
  }

  const secret = PropertiesService.getScriptProperties().getProperty('SHORTCUT_SECRET') || '';
  if (secret.length < 24 || !safeEqual(body && body.token, secret)) {
    console.warn(JSON.stringify({ event: 'applepay_forbidden' }));
    return jsonReply_({ ok: false, message: '記帳失敗：驗證失敗' });
  }

  const parsed = parseApplePayPayload(body, taipeiNow_());
  if (!parsed.ok) {
    console.warn(JSON.stringify({ event: 'applepay_invalid', reason: parsed.reason, shape: parsed.shape }));
    return jsonReply_({ ok: false, message: '記帳失敗：' + parsed.reason });
  }
  if (body.dryRun === true) {
    return jsonReply_({ ok: true, dryRun: true, message: '試跑成功（沒有寫入）', card: parsed.txn.card });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25 * 1000)) {
    console.warn(JSON.stringify({ event: 'applepay_busy' }));
    return jsonReply_({ ok: false, message: '記帳失敗：系統忙碌，這筆會等銀行通知信入帳' });
  }
  try {
    const r = saveApplePayTxn_(parsed);
    console.log(JSON.stringify({ event: 'applepay_saved', result: r.result, card: parsed.txn.card }));
    const message = r.result === 'merged' ? '已記帳（已和銀行通知合併）' : r.result === 'duplicate' ? '已記帳（之前已收到）' : '已記帳';
    return jsonReply_({ ok: true, message });
  } catch (err) {
    console.error(JSON.stringify({ event: 'applepay_error', reason: String((err && err.message) || err).slice(0, 300) }));
    return jsonReply_({ ok: false, message: '記帳失敗：寫入錯誤' });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 寫入一筆 Apple Pay 交易。
 * - 同一個 txnId 已存在（或已併進 Email 筆）→ duplicate，不重複寫
 * - 少見的反方向：信件已先入帳 → 併進那筆 Email 交易（SPEC 第 6 節）
 * - 否則新增
 * @return {{result: 'created' | 'merged' | 'duplicate'}}
 */
function saveApplePayTxn_(parsed) {
  const { uid } = getSettings_();
  const { txnId, txn } = parsed;
  if (fbExists_(`users/${uid}/txns/${txnId}`) || fbExists_(`users/${uid}/meta/mergedApplePay/${txnId}`)) {
    return { result: 'duplicate' };
  }
  const userRules = loadUserRules_(uid);
  const win = CONFIG.MERGE_WINDOW_MIN;
  const candidates = txn.card === 'unknown' ? [] : fbTxnsBetween_(uid, shiftMinutes(txn.date, -win), shiftMinutes(txn.date, win));
  const email = findMergeCandidate(txn, candidates, 'email', win);
  if (email) {
    const c = classifyTxn(txn.merchant, email.storeType, userRules);
    const patch = mergePatchForEmail(email, txn, c.category);
    const updates = {};
    Object.keys(patch).forEach((k) => { updates[`txns/${email.id}/${k}`] = patch[k]; });
    updates[`meta/mergedApplePay/${txnId}`] = email.id;
    fbPatch_(`users/${uid}`, updates); // 一次寫入，不會只寫一半
    return { result: 'merged' };
  }
  const c = classifyTxn(txn.merchant, '', userRules);
  fbPut_(`users/${uid}/txns/${txnId}`, Object.assign({}, txn, { category: c.category, createdAt: { '.sv': 'timestamp' } }));
  return { result: 'created' };
}

function jsonReply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** 現在的台灣時間 'YYYY-MM-DDTHH:mm' */
function taipeiNow_() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', "yyyy-MM-dd'T'HH:mm");
}
