/**
 * Apple Pay 捷徑的接收端（SPEC 第 5 節）。部署成網頁應用程式：以 Charlie 身分執行、存取權「所有人」。
 * - 擋人靠 SHORTCUT_SECRET（指令碼屬性）；這支程式不碰 Gmail，只寫 Firebase。
 * - 回覆是一句純文字（例如「已記帳」「記帳失敗：沒有店名」），捷徑直接把它放進通知。
 *   iOS 27 的捷徑讀不出 JSON 裡的欄位，所以不回 JSON（2026/12/01 實測）。
 * - Apps Script 網頁應用程式無法設定 HTTP 狀態碼：成功失敗都回 200。
 *   成功的句子以「已記帳」開頭，失敗的以「記帳失敗：」開頭。
 * - log 只記事件和原因，不記 token、店名、金額。
 * - body.action === 'orders'／'invoices'：讀網購訂單信（Orders.gs）、電子發票信（Invoices.gs），Claude 在 Mac 上試跑用；回 JSON，不含品項名稱。
 * - body.action === 'statement'：信用卡帳單匯入（Statement.gs，SPEC 第 4.2 節），由 Claude 在 Mac 上送，一樣要 token。
 * - body.action === 'bank_push'／'esun_push'（或欄位裡有銀行通知的樣子）：刷卡通知記帳（BankPush.gs、EsunPush.gs）。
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
  if (body.action === 'orders') return handleImport_(body, importOrders_);
  if (body.action === 'invoices') return handleImport_(body, importInvoices_);
  if (body.action === 'bank_push' || body.action === 'esun_push' || (!body.action && looksLikeBankPush(body))) {
    return body.action === 'esun_push' || pushKind(bankPushText_(body)) === 'esun' ? handleEsunPush_(body) : handleBankPush_(body);
  }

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
    const message = r.result === 'merged' ? '已記帳（已和銀行通知合併）' : r.result === 'push' ? '已記帳（已和刷卡通知合併）' : r.result === 'duplicate' ? '已記帳（之前已收到）' : '已記帳';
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
 * - v14：刷卡通知已經先記了（同卡、同金額、10 分鐘內）→ 那筆改成 Apple Pay 的店名、卡別
 * - 否則新增
 * @return {{result: 'created' | 'merged' | 'push' | 'duplicate'}}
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
  const push = findPushForApplePay(txn, candidates);
  if (push) {
    const c = classifyTxn(txn.merchant, '', userRules);
    const patch = mergePatchPushToApplePay(push, txn, c.category);
    const updates = {};
    Object.keys(patch).forEach((k) => { updates[`txns/${push.id}/${k}`] = patch[k]; });
    updates[`meta/mergedApplePay/${txnId}`] = push.id;
    fbPatch_(`users/${uid}`, updates);
    return { result: 'push' };
  }
  const c = classifyTxn(txn.merchant, '', userRules);
  fbPut_(`users/${uid}/txns/${txnId}`, Object.assign({}, txn, { category: c.category, createdAt: { '.sv': 'timestamp' } }));
  return { result: 'created' };
}

/**
 * 玉山推播記帳（EsunPush.gs，Apps Script v13）：iPhone 捷徑「收到玉山銀行的通知時」送來通知文字。
 * 回一句純文字，捷徑直接顯示：成功以「已記帳」開頭，失敗以「記帳失敗：」開頭。
 * log 只記事件、原因、文字長相（數字換成 9），不記金額。
 */
function handleEsunPush_(body) {
  const parsed = parseEsunPush(body, taipeiNow_());
  if (!parsed.ok) {
    console.warn(JSON.stringify({ event: 'esunpush_invalid', reason: parsed.reason, shape: parsed.shape }));
    return textReply_('記帳失敗：' + parsed.reason);
  }
  const { txn } = parsed;
  if (body.dryRun === true) {
    return textReply_(`試跑成功（沒有寫入）：玉山卡 ${txn.amount} 元、${txn.date.replace('T', ' ')}`);
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25 * 1000)) {
    console.warn(JSON.stringify({ event: 'esunpush_busy' }));
    return textReply_('記帳失敗：系統忙碌，這筆會等玉山帳單入帳');
  }
  try {
    const r = saveEsunPushTxn_(parsed);
    console.log(JSON.stringify({ event: 'esunpush_saved', result: r.result }));
    const message = r.result === 'duplicate' ? '已記帳（之前已收到）'
      : r.result === 'manual' ? '已記帳（之前用＋記過，沒有重複記）'
      : `已記帳：玉山卡 ${txn.amount} 元`;
    return textReply_(message);
  } catch (err) {
    console.error(JSON.stringify({ event: 'esunpush_error', reason: String((err && err.message) || err).slice(0, 300) }));
    return textReply_('記帳失敗：寫入錯誤');
  } finally {
    lock.releaseLock();
  }
}

/**
 * 寫入一筆玉山推播交易（decideEsunPush 決定新增、重送、或已經用＋記過）。
 * 用＋記過的那筆不動（店名、分類都照 Charlie 記的），只記在 meta/pushMatched，重送時不會再新增。
 * @return {{result: 'created' | 'duplicate' | 'manual'}}
 */
function saveEsunPushTxn_(parsed) {
  const { uid } = getSettings_();
  const { txnId, txn } = parsed;
  if (fbExists_(`users/${uid}/txns/${txnId}`) || fbExists_(`users/${uid}/meta/pushMatched/${txnId}`)) {
    return { result: 'duplicate' };
  }
  const win = ESUN_PUSH_MANUAL_MIN;
  const candidates = fbTxnsBetween_(uid, shiftMinutes(txn.date, -win), shiftMinutes(txn.date, win));
  const matched = fbGet_(`users/${uid}/meta/pushMatched`) || {};
  const usedManual = {};
  Object.keys(matched).forEach((k) => { usedManual[matched[k]] = true; });
  const d = decideEsunPush(txn, candidates, usedManual);
  if (d.result === 'duplicate') return { result: 'duplicate' };
  if (d.result === 'manual') {
    fbPut_(`users/${uid}/meta/pushMatched/${txnId}`, d.id);
    return { result: 'manual' };
  }
  fbPut_(`users/${uid}/txns/${txnId}`, Object.assign({}, txn, { createdAt: { '.sv': 'timestamp' } }));
  return { result: 'created' };
}

/**
 * 中信、國泰刷卡通知記帳（BankPush.gs，Apps Script v14）：iPhone 捷徑「收到中國信託／國泰世華的通知時」送來通知內文。
 * 回一句純文字，捷徑直接顯示：成功以「已記帳」開頭，失敗以「記帳失敗：」開頭，不是刷卡通知回「略過：」。
 * log 只記事件、原因、文字長相（數字換成 9、店名拿掉），不記金額、店名。
 */
function handleBankPush_(body) {
  const parsed = parseBankPush(body, taipeiNow_());
  if (!parsed.ok) {
    if (parsed.skip) {
      console.log(JSON.stringify({ event: 'bankpush_skip', shape: parsed.shape }));
      return textReply_('略過：不是刷卡通知');
    }
    console.warn(JSON.stringify({ event: 'bankpush_invalid', reason: parsed.reason, shape: parsed.shape }));
    return textReply_('記帳失敗：' + parsed.reason);
  }
  const { txn, kind } = parsed;
  const label = kind === 'ctbc' ? '中信卡' : `國泰 ${txn.card}${txn.merchant ? ' ' + txn.merchant : ''}`;
  if (body.dryRun === true) {
    return textReply_(`試跑成功（沒有寫入）：${label} ${txn.amount} 元、${txn.date.replace('T', ' ')}`);
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25 * 1000)) {
    console.warn(JSON.stringify({ event: 'bankpush_busy', kind }));
    return textReply_('記帳失敗：系統忙碌，請晚點再試');
  }
  try {
    const r = saveBankPushTxn_(parsed);
    console.log(JSON.stringify({ event: 'bankpush_saved', kind, result: r.result }));
    const message = r.result === 'duplicate' ? '已記帳（之前已收到）'
      : r.result === 'applepay' ? '已記帳（Apple Pay 已經記了，沒有重複）'
      : r.result === 'email' ? '已記帳（銀行通知信已經記了，沒有重複）'
      : r.result === 'manual' ? '已記帳（之前用＋記過，沒有重複記）'
      : `已記帳：${label} ${txn.amount} 元`;
    return textReply_(message);
  } catch (err) {
    console.error(JSON.stringify({ event: 'bankpush_error', kind, reason: String((err && err.message) || err).slice(0, 300) }));
    return textReply_('記帳失敗：寫入錯誤');
  } finally {
    lock.releaseLock();
  }
}

/**
 * 寫入一筆刷卡通知交易（decideBankPush 決定新增、或已經有同一筆）。
 * 已經有的那筆不動，只記在 meta/pushMatched（通知 id → 那筆的 id），重送時不會再新增。
 * @return {{result: 'created' | 'duplicate' | 'applepay' | 'email' | 'manual'}}
 */
function saveBankPushTxn_(parsed) {
  const { uid } = getSettings_();
  const { txnId, txn } = parsed;
  if (fbExists_(`users/${uid}/txns/${txnId}`) || fbExists_(`users/${uid}/meta/pushMatched/${txnId}`)) {
    return { result: 'duplicate' };
  }
  const candidates = fbTxnsBetween_(uid, shiftMinutes(txn.date, -PUSH_MANUAL_MIN), shiftMinutes(txn.date, PUSH_MANUAL_MIN));
  const matched = fbGet_(`users/${uid}/meta/pushMatched`) || {};
  const used = {};
  Object.keys(matched).forEach((k) => { used[matched[k]] = true; });
  const d = decideBankPush(txn, candidates, used);
  if (d.result !== 'create') {
    fbPut_(`users/${uid}/meta/pushMatched/${txnId}`, d.id);
    return { result: d.result };
  }
  const category = txn.merchant ? classifyTxn(txn.merchant, '', loadUserRules_(uid)).category : '其他';
  fbPut_(`users/${uid}/txns/${txnId}`, Object.assign({}, txn, { category, createdAt: { '.sv': 'timestamp' } }));
  return { result: 'created' };
}

/**
 * 帳單匯入（只有 Claude 在 Mac 上會送，回 JSON，方便列出每一筆給 Charlie 確認）：
 * - 每一筆標狀態：new（要新增）／matched（通知信等已經記過同一筆；diff = 日期差幾天）／imported（這份帳單之前匯入過）
 * - 已經被其他期帳單配過的通知信等，不再拿來配（claimedTxnIds）
 * - dryRun：只回清單，不寫入
 * - 寫入時只新增 new；matched 也留記號，之後重送直接跳過；在 App 刪掉的那筆不會被補回來
 */
function handleStatement_(body) {
  const parsed = parseStatementPayload(body);
  if (!parsed.ok) {
    console.warn(JSON.stringify({ event: 'statement_invalid', reason: parsed.reason }));
    return jsonReply_({ ok: false, message: '記帳失敗：' + parsed.reason });
  }
  const dryRun = body.dryRun === true;
  const lock = LockService.getScriptLock();
  if (!dryRun && !lock.tryLock(25 * 1000)) return jsonReply_({ ok: false, message: '記帳失敗：系統忙碌，請稍後再試' });
  try {
    const { uid } = getSettings_();
    const userRules = loadUserRules_(uid);
    const done = fbGet_(`users/${uid}/meta/statementRows`) || {};
    const dates = parsed.rows.map((r) => r.date).sort();
    const pad = Math.max.apply(null, STATEMENT_MATCH_DAYS); // 比對最多看前後幾天
    const existing = fbTxnsBetween_(uid, shiftDay_(dates[0], -pad) + 'T00:00', shiftDay_(dates[dates.length - 1], pad) + 'T23:59');
    const claimed = claimedTxnIds(done, parsed.rows); // 其他期帳單配過的不再用
    const rows = matchStatementRows(parsed.rows, existing, claimed).map(({ row, match, diff }) => ({
      id: row.id,
      date: row.date,
      amount: row.amount,
      merchant: row.merchant,
      name: aliasName(row.merchant),
      card: row.card,
      category: classifyTxn(aliasName(row.merchant), '', userRules).category,
      status: done[row.id] ? 'imported' : match ? 'matched' : 'new',
      match,
      diff, // 配到的那筆日期差幾天（試跑清單標「差 N 天」用）
    }));
    const count = (st) => rows.filter((r) => r.status === st).length;
    const summary = `新增 ${count('new')} 筆、通知信已記過 ${count('matched')} 筆、之前已匯入 ${count('imported')} 筆`;
    if (dryRun) return jsonReply_({ ok: true, dryRun: true, message: '試跑（沒有寫入）：' + summary, rows });

    const updates = {};
    rows.forEach((r) => {
      if (r.status === 'imported') return;
      if (r.status === 'new') {
        updates[`txns/${r.id}`] = Object.assign(statementTxn(parsed.month, r, r.category, r.name), { createdAt: { '.sv': 'timestamp' } });
      }
      updates[`meta/statementRows/${r.id}`] = r.match || true;
    });
    updates[`meta/statements/${parsed.bank}_${parsed.month.replace('-', '')}`] = { importedAt: { '.sv': 'timestamp' }, rows: rows.length, added: count('new') };
    fbPatch_(`users/${uid}`, updates); // 一次寫入，不會只寫一半
    console.log(JSON.stringify({ event: 'statement_saved', bank: parsed.bank, added: count('new'), matched: count('matched'), imported: count('imported') }));
    return jsonReply_({ ok: true, message: '已記帳：' + summary, rows });
  } catch (err) {
    console.error(JSON.stringify({ event: 'statement_error', reason: String((err && err.message) || err).slice(0, 300) }));
    return jsonReply_({ ok: false, message: '記帳失敗：寫入錯誤' });
  } finally {
    if (!dryRun) lock.releaseLock();
  }
}

/** 帳單匯入的回覆（給 Mac 上的程式讀，不給捷徑） */
function jsonReply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** 回一句純文字給捷徑（捷徑直接把它顯示成通知） */
function textReply_(message) {
  return ContentService.createTextOutput(message).setMimeType(ContentService.MimeType.TEXT);
}

/** 現在的台灣時間 'YYYY-MM-DDTHH:mm' */
function handleImport_(body, run) {
  try {
    const r = run({ dryRun: body.dryRun !== false });
    return ContentService.createTextOutput(JSON.stringify(r)).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    console.error(JSON.stringify({ event: 'import_action_error', reason: String((err && err.message) || err).slice(0, 300) }));
    return textReply_('讀信失敗：' + String((err && err.message) || err).slice(0, 200));
  }
}

function taipeiNow_() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', "yyyy-MM-dd'T'HH:mm");
}
