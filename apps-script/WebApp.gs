/**
 * Apple Pay 捷徑的接收端（SPEC 第 5 節）。部署成網頁應用程式：以 Charlie 身分執行、存取權「所有人」。
 * - 擋人靠 SHORTCUT_SECRET（指令碼屬性）；這支程式不碰 Gmail，只寫 Firebase。
 * - 回覆是一句純文字（例如「已記帳」「記帳失敗：沒有店名」），捷徑直接把它放進通知。
 *   iOS 27 的捷徑讀不出 JSON 裡的欄位，所以不回 JSON（2026/12/01 實測）。
 * - Apps Script 網頁應用程式無法設定 HTTP 狀態碼：成功失敗都回 200。
 *   成功的句子以「已記帳」開頭，失敗的以「記帳失敗：」開頭。
 * - log 只記事件和原因，不記 token、店名、金額。
 * - body.action === 'statement'：信用卡帳單匯入（Statement.gs，SPEC 第 4.2 節），由 Claude 在 Mac 上送，一樣要 token。
 */
function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    console.warn(JSON.stringify({ event: 'applepay_bad_json' }));
    return textReply_('記帳失敗：資料格式不對');
  }

  const secret = PropertiesService.getScriptProperties().getProperty('SHORTCUT_SECRET') || '';
  if (secret.length < 24 || !safeEqual(body && body.token, secret)) {
    console.warn(JSON.stringify({ event: 'applepay_forbidden' }));
    return textReply_('記帳失敗：驗證失敗');
  }
  if (body.action === 'statement') return handleStatement_(body);

  const parsed = parseApplePayPayload(body, taipeiNow_());
  if (!parsed.ok) {
    console.warn(JSON.stringify({ event: 'applepay_invalid', reason: parsed.reason, shape: parsed.shape }));
    return textReply_('記帳失敗：' + parsed.reason);
  }
  if (body.dryRun === true) {
    return textReply_('試跑成功（沒有寫入）：卡別 ' + parsed.txn.card);
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25 * 1000)) {
    console.warn(JSON.stringify({ event: 'applepay_busy' }));
    return textReply_('記帳失敗：系統忙碌，這筆會等銀行通知信入帳');
  }
  try {
    const r = saveApplePayTxn_(parsed);
    console.log(JSON.stringify({ event: 'applepay_saved', result: r.result, card: parsed.txn.card }));
    const message = r.result === 'merged' ? '已記帳（已和銀行通知合併）' : r.result === 'duplicate' ? '已記帳（之前已收到）' : '已記帳';
    return textReply_(message);
  } catch (err) {
    console.error(JSON.stringify({ event: 'applepay_error', reason: String((err && err.message) || err).slice(0, 300) }));
    return textReply_('記帳失敗：寫入錯誤');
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

/**
 * 帳單匯入：每筆用穩定的 ID 寫入；記過的（/meta/statementRows 有記號）跳過，
 * 所以同一份帳單重送不會重複，Charlie 在 App 刪掉的那筆也不會被補回來。
 */
function handleStatement_(body) {
  const parsed = parseStatementPayload(body);
  if (!parsed.ok) {
    console.warn(JSON.stringify({ event: 'statement_invalid', reason: parsed.reason }));
    return textReply_('記帳失敗：' + parsed.reason);
  }
  if (body.dryRun === true) return textReply_(`試跑成功（沒有寫入）：${parsed.rows.length} 筆`);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25 * 1000)) return textReply_('記帳失敗：系統忙碌，請稍後再試');
  try {
    const { uid } = getSettings_();
    const userRules = loadUserRules_(uid);
    const done = fbGet_(`users/${uid}/meta/statementRows`) || {};
    const updates = {};
    let added = 0;
    parsed.rows.forEach((r) => {
      if (done[r.id]) return;
      const c = classifyTxn(r.merchant, '', userRules);
      updates[`txns/${r.id}`] = Object.assign(statementTxn(parsed.bank, parsed.month, r, c.category), { createdAt: { '.sv': 'timestamp' } });
      updates[`meta/statementRows/${r.id}`] = true;
      added++;
    });
    updates[`meta/statements/${parsed.bank}_${parsed.month.replace('-', '')}`] = { importedAt: { '.sv': 'timestamp' }, rows: parsed.rows.length };
    fbPatch_(`users/${uid}`, updates); // 一次寫入，不會只寫一半
    const skipped = parsed.rows.length - added;
    console.log(JSON.stringify({ event: 'statement_saved', bank: parsed.bank, added, skipped }));
    return textReply_(`已記帳 ${added} 筆` + (skipped ? `（另 ${skipped} 筆之前已記過）` : ''));
  } catch (err) {
    console.error(JSON.stringify({ event: 'statement_error', reason: String((err && err.message) || err).slice(0, 300) }));
    return textReply_('記帳失敗：寫入錯誤');
  } finally {
    lock.releaseLock();
  }
}

/** 回一句純文字給捷徑（捷徑直接把它顯示成通知） */
function textReply_(message) {
  return ContentService.createTextOutput(message).setMimeType(ContentService.MimeType.TEXT);
}

/** 現在的台灣時間 'YYYY-MM-DDTHH:mm' */
function taipeiNow_() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', "yyyy-MM-dd'T'HH:mm");
}
