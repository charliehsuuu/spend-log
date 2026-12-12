/**
 * 網購訂單信（2A，2026/12/13 Charlie）：讀 momo「訂單確認中」信，存下訂單時間和品項，
 * App 拿來配對刷卡那一筆（同時間），同一樣東西買 3 件以上就在首頁問「這是福委墊款嗎？」。
 * 銀行通知信只有店名和金額，看不到買了什麼，所以要另外讀訂單信。
 *
 * 寫入 /users/{uid}/orders/momo_{訂單編號} = { shop, date, items: [{ name, qty }], msgId }
 * 已經讀過的信記在 /users/{uid}/meta/orderMsgs/{msgId}，重跑不重讀。
 * 上半部是純函式（可在電腦上用 node 測試），下半部才呼叫 Gmail／Firebase。
 */

const ORDER_SENDERS = [
  // momo 訂單成立信。寄件者驗證和中信一樣：DKIM 通過、而且網域是 momoshop.com.tw
  { shop: 'momo', domain: 'momoshop.com.tw', query: 'from:service@momoshop.com.tw subject:訂單確認中' },
];
const ORDER_LOOKBACK = '45d';
const DEPT_QTY = 3; // 同一樣東西買這麼多件以上 → 像部門開銷，問一下

/** HTML → 一行一行的文字 */
function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|td|th|li|h\d|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t　]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n');
}

/**
 * 解析 momo 訂單確認信（HTML 或文字都可以）。
 * @return {{ok: boolean, reason: string, orderNo: string, date: string, items: {name: string, qty: number}[]}}
 *   date 是台灣時間 'YYYY-MM-DDTHH:mm'；同一個商品編號出現幾次就是幾件
 */
function parseMomoOrder(htmlOrText) {
  const text = /<[a-z]/i.test(String(htmlOrText)) ? htmlToText(htmlOrText) : String(htmlOrText || '');
  const fail = (reason) => ({ ok: false, reason, orderNo: '', date: '', items: [] });
  const no = text.match(/訂單編號\s*[：:][\s|]*\[?(\d{10,20})/) || text.match(/您的訂單\s*(\d{10,20})/);
  if (!no) return fail('找不到訂單編號');
  const d = text.match(/訂單日期\s*[：:][\s|]*(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!d) return fail('找不到訂單日期');
  const p = (x) => String(x).padStart(2, '0');
  const date = `${d[1]}-${p(d[2])}-${p(d[3])}T${p(d[4])}:${d[5]}`;

  const start = text.indexOf('訂購商品');
  if (start < 0) return fail('找不到訂購商品');
  let end = text.indexOf('查看完整訂單', start);
  if (end < 0) end = start + 3000;
  const block = text.slice(start, end);
  const byCode = new Map();
  const re = /\[(\d{5,12})\]\s*([^\n[|]+)/g;
  let m;
  while ((m = re.exec(block))) {
    const code = m[1];
    const name = m[2].trim().slice(0, 80);
    const cur = byCode.get(code);
    if (cur) cur.qty++;
    else byCode.set(code, { name, qty: 1 });
  }
  if (!byCode.size) return fail('訂購商品是空的');
  return { ok: true, reason: '', orderNo: no[1], date, items: [...byCode.values()] };
}

/** 同一樣東西買 DEPT_QTY 件以上 → 像部門開銷 */
function orderLooksDept(items) {
  return (items || []).some((it) => Number(it && it.qty) >= DEPT_QTY);
}

// ===== 以下呼叫 Gmail／Firebase =====

/**
 * 每小時（importFromGmail）順便跑；也可以從網頁應用程式用 action: 'orders' 試跑（dryRun 不寫入）。
 * @return {{dryRun: boolean, messages: number, saved: number, existed: number, skipped: Object[], orders: Object[]}}
 */
function importOrders_(opts) {
  const dryRun = !!(opts && opts.dryRun);
  const uid = getSettings_().uid;
  const stats = { dryRun, messages: 0, saved: 0, existed: 0, skipped: [], orders: [] };
  for (const src of ORDER_SENDERS) {
    const res = Gmail.Users.Messages.list('me', { q: `${src.query} newer_than:${ORDER_LOOKBACK}`, maxResults: 50 });
    for (const { id } of res.messages || []) {
      stats.messages++;
      if (!dryRun && fbExists_(`users/${uid}/meta/orderMsgs/${id}`)) { stats.existed++; continue; }
      const msg = Gmail.Users.Messages.get('me', id, { format: 'full' });
      const headers = (msg.payload && msg.payload.headers) || [];
      const check = verifyCtbcSender(headers, src.domain); // 名字是中信，但判斷方式通用：DKIM＋From 網域
      if (!check.ok) {
        stats.skipped.push({ msgId: id, reason: '寄件者驗證沒過：' + check.reason });
        console.warn(JSON.stringify({ event: 'order_untrusted_sender', msgId: id, reason: check.reason }));
        continue;
      }
      const html = extractHtml_(id, msg.payload);
      const o = parseMomoOrder(html);
      if (!o.ok) {
        stats.skipped.push({ msgId: id, reason: o.reason });
        console.warn(JSON.stringify({ event: 'order_parse_failed', msgId: id, reason: o.reason }));
        continue;
      }
      const key = `${src.shop}_${o.orderNo}`;
      stats.orders.push({ key, date: o.date, kinds: o.items.length, maxQty: Math.max(...o.items.map((it) => it.qty)), looksDept: orderLooksDept(o.items) });
      if (dryRun) continue;
      fbPatch_(`users/${uid}`, {
        [`orders/${key}`]: { shop: src.shop, date: o.date, items: o.items, msgId: id },
        [`meta/orderMsgs/${id}`]: key,
      });
      stats.saved++;
    }
  }
  console.log(JSON.stringify({ event: dryRun ? 'orders_dry_run' : 'orders_done', messages: stats.messages, saved: stats.saved, existed: stats.existed, skipped: stats.skipped.length }));
  return stats;
}
