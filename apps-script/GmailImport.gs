/**
 * Gmail 匯入（SPEC 第 4 節）。每小時由觸發器執行 importFromGmail()。
 * 讀信用 Gmail 進階服務（Gmail API），只需要 gmail.modify 權限（讀信＋貼標籤），不能刪信、寄信。
 */
function importFromGmail() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10 * 1000)) {
    console.warn('上一輪還在執行，這輪跳過');
    return null;
  }
  try {
    // 順便檢查固定支出（Recurring.gs）；出錯只記 log，不影響讀信
    try {
      runRecurring_();
    } catch (err) {
      console.error(JSON.stringify({ event: 'recurring_error', reason: String((err && err.message) || err).slice(0, 300) }));
    }
    const result = runImport_({ dryRun: false });
    // v22：國泰隔天的消費彙整通知 → 核對、補漏記的（CathayMail.gs）
    try {
      importCathay_({ dryRun: false });
    } catch (err) {
      console.error(JSON.stringify({ event: 'cathay_error', reason: String((err && err.message) || err).slice(0, 300) }));
    }
    // 2A：順便讀網購訂單信（Orders.gs）；出錯只記 log，不影響記帳
    try {
      importOrders_({ dryRun: false });
    } catch (err) {
      console.error(JSON.stringify({ event: 'orders_error', reason: String((err && err.message) || err).slice(0, 300) }));
    }
    // 第二階段：發票上有公司統編 → 自動改成福委墊款（Invoices.gs；要在刷卡、訂單之後）
    try {
      importInvoices_({ dryRun: false });
    } catch (err) {
      console.error(JSON.stringify({ event: 'invoices_error', reason: String((err && err.message) || err).slice(0, 300) }));
    }
    // v21：用 Uber Eats、Google Play 收據補店名和分類（Receipts.gs；要在刷卡之後）
    try {
      importReceipts_({ dryRun: false });
    } catch (err) {
      console.error(JSON.stringify({ event: 'receipts_error', reason: String((err && err.message) || err).slice(0, 300) }));
    }
    return result;
  } finally {
    lock.releaseLock();
  }
}

/**
 * @param {{dryRun: boolean}} opts  dryRun = 只讀信、解析、分類、統計；不寫 Firebase、不貼標籤
 */
function runImport_(opts) {
  const dryRun = !!(opts && opts.dryRun);
  const started = Date.now();
  const uid = dryRun ? '' : getSettings_().uid;
  const labelIds = dryRun ? {} : ensureLabels_();
  const userRules = dryRun ? [] : loadUserRules_(uid);
  const query = buildGmailQuery_();

  // 先把符合條件的信全部列出來再處理（邊處理邊貼標籤會讓分頁結果跑掉）
  const ids = [];
  let pageToken;
  do {
    const res = Gmail.Users.Messages.list('me', { q: query, maxResults: 100, pageToken });
    (res.messages || []).forEach((m) => ids.push(m.id));
    pageToken = res.nextPageToken;
  } while (pageToken);

  const stats = { dryRun, query, messages: ids.length, processed: 0, rows: 0, imported: 0, merged: 0, existed: 0, skippedSender: 0, failed: 0, byCategory: {}, classifiedBy: {}, unknownStoreTypes: [], timedOut: false };
  const unknownTypes = {};

  for (const id of ids) {
    if (Date.now() - started > CONFIG.MAX_RUN_MS) {
      stats.timedOut = true;
      console.warn('執行時間快到上限，剩下的信下一輪再處理');
      break;
    }
    stats.processed++;
    try {
      processMessage_(id, { uid, labelIds, userRules, stats, unknownTypes, dryRun });
    } catch (e) {
      stats.failed++;
      console.error(JSON.stringify({ event: 'parse_failed', msgId: id, reason: String((e && e.message) || e) }));
      if (!dryRun) {
        try { addLabel_(id, labelIds.failed); } catch (e2) { console.error('貼「記帳失敗」標籤也失敗：' + e2.message); }
      }
    }
  }

  stats.unknownStoreTypes = Object.keys(unknownTypes);
  if (!dryRun && stats.unknownStoreTypes.length) fbPatch_(`users/${uid}/meta/unknownStoreTypes`, unknownTypes);
  stats.seconds = Math.round((Date.now() - started) / 1000);
  console.log(JSON.stringify(Object.assign({ event: dryRun ? 'dry_run_done' : 'import_done' }, stats)));
  return stats;
}

function processMessage_(id, ctx) {
  const msg = Gmail.Users.Messages.get('me', id, { format: 'full' });
  const headers = (msg.payload && msg.payload.headers) || [];

  // SPEC 4.1：寄件者驗證沒過 → 不寫入、記 log（不含內文金額）、貼「記帳略過」
  const check = verifyCtbcSender(headers, CONFIG.TRUSTED_DOMAIN);
  if (!check.ok) {
    ctx.stats.skippedSender++;
    console.warn(JSON.stringify({ event: 'skip_untrusted_sender', msgId: id, from: headerValue_(headers, 'From'), date: headerValue_(headers, 'Date'), reason: check.reason }));
    if (!ctx.dryRun) addLabel_(id, ctx.labelIds.skipped);
    return;
  }

  const html = extractHtml_(id, msg.payload);
  if (!html) throw new Error('找不到 HTML 內容');
  const parsed = parseCtbcHtml(html);
  if (parsed.errors.length) throw new Error(parsed.errors.join('；'));
  if (!parsed.rows.length) throw new Error('信裡找不到交易表格');

  // SPEC 第 6 節：先撈出這封信時間範圍內的交易，給合併用（Apple Pay 前後 10 分鐘；手動記的前後 3 天，v10）
  const win = CONFIG.MERGE_WINDOW_MIN;
  const manualWin = CONFIG.MANUAL_MERGE_WINDOW_MIN;
  const fetchWin = Math.max(win, manualWin);
  const dates = parsed.rows.map((r) => r.date).sort();
  const candidates = ctx.dryRun ? [] : fbTxnsBetween_(ctx.uid, shiftMinutes(dates[0], -fetchWin), shiftMinutes(dates[dates.length - 1], fetchWin));
  const used = {};

  const updates = {};
  let created = 0;
  parsed.rows.forEach((row, i) => {
    ctx.stats.rows++;
    const txnId = `e_${id}_${i + 1}`;
    // 已經存在（或已併進 Apple Pay 筆）就跳過：重跑不重複，也不會蓋掉在 App 裡改過的店名／分類
    if (!ctx.dryRun && (fbExists_(`users/${ctx.uid}/txns/${txnId}`) || fbExists_(`users/${ctx.uid}/meta/mergedEmailRows/${txnId}`))) {
      ctx.stats.existed++;
      return;
    }

    // v18：中信的捷運入帳（一天合成一筆）→ 跟出站當下記的車資核對，不重複記（Metro.gs）
    const metro = isMetroMerchant(row.merchant) ? settleMetro({ date: row.date, amount: row.amount, card: row.last4 }, candidates, used) : null;
    if (metro) {
      metro.ids.forEach((x) => { used[x] = true; });
      const night = findMergeCandidate({ date: row.date, amount: row.amount, card: 'ctbc' }, candidates, 'push', win, used);
      if (night) used[night.id] = true;
      Object.assign(updates, metroSettleUpdates(metro, {
        id: txnId, date: row.date, amount: row.amount, card: row.last4, merchant: row.merchant, storeType: row.storeType, txnType: row.txnType, emailMsgId: id,
      }, night && night.id));
      updates[`meta/mergedEmailRows/${txnId}`] = metro.ids[0];
      ctx.stats.merged++;
      return;
    }

    // 找得到同卡、同金額、10 分鐘內、還沒合併的 Apple Pay 交易 → 併進那筆（銀行有中文店名就用銀行的，v19）
    const ap = findMergeCandidate({ date: row.date, amount: row.amount, card: row.last4 }, candidates, 'applepay', win, used);
    if (ap) {
      used[ap.id] = true;
      const c = classifyMerged(ap.merchant, row.merchant, row.storeType, ctx.userRules);
      if (c.unknownStoreType) ctx.unknownTypes[toFirebaseKey(row.storeType)] = true;
      const patch = mergePatchForApplePay(ap, row, id, c.category);
      if (ap.transit) Object.assign(patch, notMetroPatch(ap, row, classifyTxn(row.merchant, row.storeType, ctx.userRules).category));
      Object.keys(patch).forEach((k) => { updates[`txns/${ap.id}/${k}`] = patch[k]; });
      updates[`meta/mergedEmailRows/${txnId}`] = ap.id;
      ctx.stats.merged++;
      return;
    }

    // v14：刷卡當下中信通知記的那筆（卡記 'ctbc'、同金額、10 分鐘內）→ 補上店名、卡別、商店類型
    const ps = findMergeCandidate({ date: row.date, amount: row.amount, card: 'ctbc' }, candidates, 'push', win, used);
    if (ps) {
      used[ps.id] = true;
      const c = classifyTxn(row.merchant, row.storeType, ctx.userRules);
      if (c.unknownStoreType) ctx.unknownTypes[toFirebaseKey(row.storeType)] = true;
      const patch = mergePatchForPush(ps, row, id, c.category);
      // v23：通知當下沒猜到是捷運（例：3 點多入帳），信確認是捷運 → 日期改記前一天
      if (isMetroMerchant(row.merchant) && !ps.bankDate) Object.assign(patch, metroRideFields(ps.date, metroTaps_(ctx)));
      Object.keys(patch).forEach((k) => { updates[`txns/${ps.id}/${k}`] = patch[k]; });
      updates[`meta/mergedEmailRows/${txnId}`] = ps.id;
      ctx.stats.merged++;
      return;
    }

    // v10：沒有 Apple Pay 筆 → 找同卡、同金額、3 天內、用＋手動記的 → 併進那筆（不會重複記，分類照手動選的）
    const mn = findMergeCandidate({ date: row.date, amount: row.amount, card: row.last4 }, candidates, 'manual', manualWin, used);
    if (mn) {
      used[mn.id] = true;
      const patch = mergePatchForManual(mn, row, id);
      Object.keys(patch).forEach((k) => { updates[`txns/${mn.id}/${k}`] = patch[k]; });
      updates[`meta/mergedEmailRows/${txnId}`] = mn.id;
      ctx.stats.merged++;
      return;
    }

    const c = classifyTxn(row.merchant, row.storeType, ctx.userRules);
    ctx.stats.byCategory[c.category] = (ctx.stats.byCategory[c.category] || 0) + 1;
    ctx.stats.classifiedBy[c.by] = (ctx.stats.classifiedBy[c.by] || 0) + 1;
    if (c.unknownStoreType) ctx.unknownTypes[toFirebaseKey(row.storeType)] = true;
    created++;
    updates[`txns/${txnId}`] = Object.assign({
      date: row.date,
      amount: row.amount,
      merchant: row.merchant,
      merchantRaw: row.merchant,
      category: c.category,
      card: row.last4,
      source: 'email',
      storeType: row.storeType,
      txnType: row.txnType,
      note: '',
      emailMsgId: id,
      merged: false,
      createdAt: { '.sv': 'timestamp' },
    }, isMetroMerchant(row.merchant) ? metroRideFields(row.date, metroTaps_(ctx)) : {}); // v23：捷運記前一天
  });

  if (!ctx.dryRun) {
    if (Object.keys(updates).length) fbPatch_(`users/${ctx.uid}`, updates); // 同一封信的所有列（含合併）一次寫入
    addLabel_(id, ctx.labelIds.done);
  }
  ctx.stats.imported += created;
}

/** 沒有店名的感應紀錄（v23：捷運搭車時間用）；同一輪只讀一次 */
function metroTaps_(ctx) {
  if (ctx.dryRun) return null;
  if (ctx.metroTaps === undefined) ctx.metroTaps = fbGet_(`users/${ctx.uid}/meta/noMerchantTaps`);
  return ctx.metroTaps;
}

/** 找出 text/html 部分並依 charset 解碼（中信的信是 Big5） */
function extractHtml_(msgId, payload) {
  const part = findPart_(payload, 'text/html');
  if (!part) return '';
  let data = part.body && part.body.data;
  if (!data && part.body && part.body.attachmentId) {
    data = Gmail.Users.Messages.Attachments.get('me', msgId, part.body.attachmentId).data;
  }
  if (!data) return '';
  // 進階服務有時給 base64url 字串、有時直接給位元組陣列，兩種都處理
  const bytes = typeof data === 'string' ? Utilities.base64DecodeWebSafe(padBase64_(data)) : data;
  const blob = Utilities.newBlob(bytes);
  // 實測（2026/12/01）：信件標示 Big5，但 Gmail API 給的內容已經轉成 UTF-8；
  // 照標示用 Big5 解會變亂碼。所以先試 UTF-8，有無效字元（�）才改用信件標示的編碼。
  const utf8 = blob.getDataAsString('UTF-8');
  if (utf8.indexOf('�') < 0) return utf8;
  const contentType = headerValue_(part.headers || [], 'Content-Type');
  const charset = (contentType.match(/charset="?([\w.:-]+)"?/i) || [])[1] || 'UTF-8';
  return blob.getDataAsString(charset);
}

function findPart_(part, mimeType) {
  if (!part) return null;
  if (String(part.mimeType).toLowerCase() === mimeType && part.body && (part.body.data || part.body.attachmentId)) return part;
  for (const child of part.parts || []) {
    const found = findPart_(child, mimeType);
    if (found) return found;
  }
  return null;
}

function padBase64_(s) {
  const t = String(s).replace(/\s+/g, '');
  return t + '='.repeat((4 - (t.length % 4)) % 4);
}

function headerValue_(headers, name) {
  const h = headers.find((x) => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? String(h.value) : '';
}

function ensureLabels_() {
  const existing = Gmail.Users.Labels.list('me').labels || [];
  const idOf = (name) => {
    const found = existing.find((l) => l.name === name);
    if (found) return found.id;
    return Gmail.Users.Labels.create({ name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }, 'me').id;
  };
  return { done: idOf(CONFIG.LABEL_DONE), failed: idOf(CONFIG.LABEL_FAILED), skipped: idOf(CONFIG.LABEL_SKIPPED) };
}

function addLabel_(msgId, labelId) {
  Gmail.Users.Messages.modify({ addLabelIds: [labelId] }, 'me', msgId);
}

function loadUserRules_(uid) {
  const data = fbGet_(`users/${uid}/rules`) || {};
  return Object.keys(data).map((k) => data[k]).filter((r) => r && r.keyword && r.category);
}
