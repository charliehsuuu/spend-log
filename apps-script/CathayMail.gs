/**
 * 國泰世華「消費彙整通知」核對（v22，2026/12/25 Charlie：不要重複記帳，用 Gmail 核對）。
 * 國泰隔天會把前一天的消費寄成一封信（卡號末四碼、刷卡時間、金額，部分有店名），等於中信的隔天通知信。
 *
 * - 對得到（同卡、同金額、10 分鐘內；用＋記的 1 天內）→ 在那筆做「已核對」記號，不新增。
 * - 對不到 → 當下漏記了，補一筆；只補 CATHAY_START 之後的。更早的舊帳完全不動，只在結果列出來。
 * - 處理過的信記在 /users/{uid}/meta/cathayMsgs/{msgId}，重跑不重做。
 * 上半部是純函式（可在電腦上用 node 測試），下半部才呼叫 Gmail／Firebase。
 */
const CATHAY_DOMAIN = 'cathaybk.com.tw';
const CATHAY_QUERY = 'from:service@pxbillrc01.cathaybk.com.tw subject:消費彙整通知';
const CATHAY_START = '2026-12-26T00:00';
const CATHAY_LOOKBACK = '14d';
const CATHAY_CARDS = ['3040']; // App 認得的國泰卡
const CATHAY_TYPES = { '交通/運輸': '交通', '一般購物': '購物' }; // 店名認不出來才看類別

/** 全形轉半形、「∕」（U+2215）轉「/」 */
function cathayText_(s) {
  return String(s || '').normalize('NFKC').replace(/\u2215/g, '/').replace(/\s+/g, ' ').trim();
}

/**
 * 每筆消費兩列：「正卡｜行動卡號｜日期｜時間｜地區」和「NT$金額｜店名｜類別｜備註」；卡號寫在上面。
 * @return {{rows: {last4, date, amount, merchant, storeType, region}[], errors: string[]}}
 */
function parseCathayHtml(html) {
  const rows = [];
  const errors = [];
  let last4 = '';
  let head = null;
  const cellRe = /<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi; // 最裡層的 tr，外框表格不算
  let tr;
  while ((tr = cellRe.exec(String(html || '')))) {
    const cells = [];
    const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    let td;
    while ((td = tdRe.exec(tr[1]))) cells.push(cathayText_(cellLines_(td[1]).join(' ')));
    const no = cells.length === 1 && cells[0].match(/卡號後4碼\s*:\s*(\d{4})$/);
    if (no) { last4 = no[1]; head = null; continue; }
    if (cells.length === 5 && /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(cells[2])) {
      if (head) errors.push('有一筆找不到金額');
      head = { date: parseCtbcDate_(`${cells[2]} ${cells[3]}`), region: cells[4] };
      continue;
    }
    if (!head || cells.length !== 4 || cells[0] === '消費金額') continue;
    const m = cells[0].match(/^NT\$ ?([\d,]+)$/);
    const amount = m ? Number(m[1].replace(/,/g, '')) : NaN;
    if (!last4 || !head.date || !(amount > 0)) errors.push('有一筆的卡號、時間或金額無法辨識');
    else rows.push({ last4, date: head.date, amount, merchant: cells[1], storeType: cells[2], region: head.region });
    head = null;
  }
  if (head) errors.push('有一筆找不到金額');
  return { rows, errors };
}

/** 帳本裡的同一筆：先找通知／Apple Pay（10 分鐘內），再找用＋記的（1 天內）；已經跟別封信核對過的不算 */
function findCathayTxn(row, candidates, used) {
  const free = (candidates || []).filter((t) => t && !t.emailMsgId && !(used && used[t.id]));
  const target = { date: row.date, amount: row.amount, card: row.last4 };
  return findPushMatch_(target, free, ['push', 'applepay'], PUSH_SAME_MIN) || findPushMatch_(target, free, ['manual'], PUSH_MANUAL_MIN);
}

function cathayCategory_(row, userRules, defaultKeywords) {
  const c = classifyTxn(row.merchant, '', userRules, defaultKeywords);
  return c.by === 'none' ? CATHAY_TYPES[row.storeType] || '其他' : c.category;
}

/** 對到的那筆要改的欄位：只補空的店名、還是「其他」的分類；Charlie 自己記或改過的不動 */
function cathayPatch(txn, row, msgId, category) {
  const patch = { merged: true, emailMsgId: msgId, emailMerchant: row.merchant, storeType: row.storeType };
  if (txn.source === 'manual') return patch;
  if (!txn.merchant && row.merchant) Object.assign(patch, { merchant: row.merchant, merchantRaw: row.merchant });
  if (canReclassify(txn) && category !== '其他') patch.category = category;
  return patch;
}

function cathayTxn(row, msgId, category) {
  const foreign = !!row.region && row.region !== 'TW';
  return {
    date: row.date, amount: row.amount, merchant: row.merchant || row.storeType, merchantRaw: row.merchant || row.storeType,
    category, card: row.last4, source: 'email', storeType: row.storeType, txnType: '',
    note: foreign ? '國外消費，約當台幣，以帳單為準' : '', emailMsgId: msgId, merged: false,
  };
}

// ===== 以下呼叫 Gmail／Firebase =====

/** 每小時（importFromGmail）跑；網頁應用程式 action: 'cathay' 可以試跑（dryRun 不寫入） */
function importCathay_(opts) {
  const dryRun = !!(opts && opts.dryRun);
  const uid = getSettings_().uid;
  const userRules = loadUserRules_(uid);
  const stats = { dryRun, messages: 0, existed: 0, matched: 0, added: 0, old: 0, skipped: [], rows: [] };
  const used = {};
  const res = Gmail.Users.Messages.list('me', { q: `${CATHAY_QUERY} newer_than:${CATHAY_LOOKBACK}`, maxResults: 50 });
  for (const { id } of res.messages || []) {
    stats.messages++;
    if (fbExists_(`users/${uid}/meta/cathayMsgs/${id}`)) { stats.existed++; continue; }
    const msg = Gmail.Users.Messages.get('me', id, { format: 'full' });
    const check = verifyCtbcSender((msg.payload && msg.payload.headers) || [], CATHAY_DOMAIN); // 名字是中信，但判斷方式通用
    if (!check.ok) { stats.skipped.push({ msgId: id, reason: '寄件者驗證沒過：' + check.reason }); continue; }
    const parsed = parseCathayHtml(extractHtml_(id, msg.payload));
    if (parsed.errors.length || !parsed.rows.length) { stats.skipped.push({ msgId: id, reason: parsed.errors.join('；') || '找不到消費' }); continue; }
    const updates = { [`meta/cathayMsgs/${id}`]: true };
    parsed.rows.forEach((row, i) => {
      const out = { date: row.date, amount: row.amount, card: row.last4, merchant: row.merchant, storeType: row.storeType, status: '' };
      stats.rows.push(out);
      if (CATHAY_CARDS.indexOf(row.last4) < 0) { out.status = 'otherCard'; return; }
      const near = fbTxnsBetween_(uid, shiftMinutes(row.date, -PUSH_MANUAL_MIN), shiftMinutes(row.date, PUSH_MANUAL_MIN));
      const hit = findCathayTxn(row, near, used);
      const category = cathayCategory_(row, userRules);
      if (hit) {
        used[hit.id] = true;
        out.status = 'matched';
        stats.matched++;
        if (row.date < CATHAY_START) return; // 舊帳不動
        const patch = cathayPatch(hit, row, id, category);
        Object.keys(patch).forEach((k) => { updates[`txns/${hit.id}/${k}`] = patch[k]; });
      } else if (row.date < CATHAY_START) {
        out.status = 'old'; // 舊帳：只列出來，不寫
        stats.old++;
      } else {
        out.status = 'new';
        stats.added++;
        updates[`txns/c_${id}_${i + 1}`] = Object.assign(cathayTxn(row, id, category), { createdAt: { '.sv': 'timestamp' } });
      }
    });
    if (!dryRun) fbPatch_(`users/${uid}`, updates); // 一封信一次寫入，不會只寫一半
  }
  console.log(JSON.stringify({ event: dryRun ? 'cathay_dry_run' : 'cathay_done', messages: stats.messages, existed: stats.existed, matched: stats.matched, added: stats.added, old: stats.old, skipped: stats.skipped.length }));
  return stats;
}
