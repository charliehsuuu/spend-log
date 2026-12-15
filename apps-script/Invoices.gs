/**
 * 電子發票自動判斷（第二階段，2026/12/15 Charlie）：讀 momo「電子發票購物明細」信。
 *   買方統編 = 公司統編 → 對應那筆刷卡自動改成「福委墊款」（不算個人消費）
 *   沒有打統編         → 維持個人消費，「請你確認」那一題自動消失
 * 發票可能比中信通知信早到：還找不到刷卡那筆就先不記號，下一輪再找。
 * 每張發票只處理一次（記在 /users/{uid}/meta/invoiceMsgs/{msgId} = 交易 id），之後 Charlie 自己改的分類不會被蓋掉。
 * 公司統編放在 PrivateRules.gs 的 COMPANY_TAX_ID（不進 GitHub）。
 * 上半部是純函式（tests/run.js 會測），下半部才呼叫 Gmail／Firebase。
 */

const INVOICE_SENDERS = [
  { shop: 'momo', domain: 'momoshop.com.tw', query: 'from:service@momoshop.com.tw subject:電子發票購物明細' },
];
const INVOICE_ADVANCE_CAT = '福委墊款'; // 跟 App 的 budget.js ADVANCE_CAT 一樣
const INVOICE_ORDER_WINDOW_MIN = 30; // 訂單時間和刷卡時間
const INVOICE_DATE_WINDOW_MIN = 3 * 24 * 60; // 沒有訂單時間可用時，看發票日期

/**
 * @return {{ok: boolean, reason: string, date: string, total: number, buyer: string, orderNo: string}}
 *   buyer 空字串 = 沒有打統編
 */
function parseMomoInvoice(htmlOrText) {
  const src = String(htmlOrText || '');
  const text = /<[a-z]/i.test(src) ? htmlToText(src) : src;
  const fail = (reason) => ({ ok: false, reason, date: '', total: 0, buyer: '', orderNo: '' });
  const d = text.match(/(20\d{2})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):\d{2}/);
  if (!d) return fail('找不到發票日期');
  const t = text.match(/(?<!銷售額)總計\s*[：:][\s|$]*([\d,]+)/);
  const total = t ? Number(t[1].replace(/,/g, '')) : 0;
  if (!(total > 0)) return fail('找不到總計金額');
  const no = text.match(/訂單號碼\s*[：:][\s|]*(\d{10,20})/);
  if (!no) return fail('找不到訂單號碼');
  const b = text.match(/買方\s*[：:][\s|]*(\d{8})(?!\d)/);
  if (!b && /買方\s*[：:]/.test(text)) return fail('有買方欄位但讀不出統編'); // 格式變了：不要當成沒打統編
  return { ok: true, reason: '', date: `${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}`, total, buyer: b ? b[1] : '', orderNo: no[1] };
}

/**
 * 找發票對應的刷卡那筆。
 * 1. 知道訂單時間：同一家店、差 30 分鐘內、金額不小於發票（一張訂單可能拆成好幾張發票），取最近的
 * 2. 否則：同一家店、金額一樣、差 3 天內，而且只有一筆符合（兩筆以上分不出來就不動）
 */
function findInvoiceTxn(invoice, orderDate, txns, shop) {
  const norm = (s) => String(s || '').normalize('NFKC').toLowerCase(); // 中信寫全形「富邦ｍｏｍｏ－ＥＣ」
  const pool = (txns || []).filter((t) => t && [t.merchant, t.merchantRaw, t.emailMerchant].some((n) => norm(n).includes(shop)));
  const gap = (t, at) => Math.abs(minutesOf(t.date) - minutesOf(at));
  if (orderDate) {
    const near = pool
      .filter((t) => gap(t, orderDate) <= INVOICE_ORDER_WINDOW_MIN && Number(t.amount) >= invoice.total)
      .sort((a, b) => gap(a, orderDate) - gap(b, orderDate));
    if (near.length) return near[0];
  }
  const at = orderDate || invoice.date;
  const same = pool.filter((t) => Number(t.amount) === invoice.total && gap(t, at) <= INVOICE_DATE_WINDOW_MIN);
  return same.length === 1 ? same[0] : null;
}

/** 這張發票要怎麼改那筆交易 */
function invoicePatch(invoice, txn, companyTaxId) {
  const isCompany = !!companyTaxId && invoice.buyer === companyTaxId;
  return isCompany ? { category: INVOICE_ADVANCE_CAT, confirmed: true } : { confirmed: true };
}

// ===== 以下呼叫 Gmail／Firebase =====

/** 每小時（importFromGmail）在匯入刷卡、訂單之後跑；網頁應用程式 action: 'invoices' 可以試跑（dryRun 不寫入） */
function importInvoices_(opts) {
  const dryRun = !!(opts && opts.dryRun);
  const uid = getSettings_().uid;
  const stats = { dryRun, messages: 0, existed: 0, waiting: 0, updated: 0, skipped: [], invoices: [] };
  for (const src of INVOICE_SENDERS) {
    const res = Gmail.Users.Messages.list('me', { q: `${src.query} newer_than:${ORDER_LOOKBACK}`, maxResults: 50 });
    for (const { id } of res.messages || []) {
      stats.messages++;
      if (fbExists_(`users/${uid}/meta/invoiceMsgs/${id}`)) { stats.existed++; continue; }
      const msg = Gmail.Users.Messages.get('me', id, { format: 'full' });
      const check = verifyCtbcSender((msg.payload && msg.payload.headers) || [], src.domain);
      const inv = check.ok ? parseMomoInvoice(extractHtml_(id, msg.payload)) : null;
      if (!inv || !inv.ok) {
        const reason = inv ? inv.reason : '寄件者驗證沒過：' + check.reason;
        stats.skipped.push({ msgId: id, reason });
        console.warn(JSON.stringify({ event: 'invoice_skipped', msgId: id, reason }));
        continue;
      }
      const order = fbGet_(`users/${uid}/orders/${src.shop}_${inv.orderNo}`);
      const orderDate = (order && order.date) || '';
      const at = orderDate || inv.date;
      const txns = fbTxnsBetween_(uid, shiftMinutes(at, -INVOICE_DATE_WINDOW_MIN), shiftMinutes(at, INVOICE_DATE_WINDOW_MIN));
      const txn = findInvoiceTxn(inv, orderDate, txns, src.shop);
      const company = inv.buyer === COMPANY_TAX_ID;
      stats.invoices.push({ orderNo: inv.orderNo, total: inv.total, company, matched: !!txn, txnDate: txn ? txn.date : '', before: txn ? txn.category : '' });
      if (!txn) { stats.waiting++; continue; }
      if (dryRun) continue;
      const updates = { [`meta/invoiceMsgs/${id}`]: txn.id };
      const patch = invoicePatch(inv, txn, COMPANY_TAX_ID);
      Object.keys(patch).forEach((k) => { updates[`txns/${txn.id}/${k}`] = patch[k]; });
      fbPatch_(`users/${uid}`, updates);
      stats.updated++;
    }
  }
  console.log(JSON.stringify({ event: dryRun ? 'invoices_dry_run' : 'invoices_done', messages: stats.messages, existed: stats.existed, waiting: stats.waiting, updated: stats.updated, skipped: stats.skipped.length }));
  return stats;
}
