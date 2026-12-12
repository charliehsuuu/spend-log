/**
 * 首頁「🔔 請你確認」（2A，2026/12/13 Charlie）：App 自動判斷，判斷不出來的才問。純函式：App 和 tests/run.js 共用。
 *
 * 會問的三種（同一筆只問一次，照這個順序）：
 *   dept      看起來像部門開銷：配到的網購訂單裡，同一樣東西買 3 件以上 →「這是福委墊款嗎？是／不是」
 *   reconcile 對不上帳：Apple Pay、或用＋記的中信卡，超過 2 天還沒跟銀行通知信合併
 *   other     分類判斷不出來（「其他」）
 * 回答過（txn.confirmed = true）就不再問。
 */
(function (root) {
  'use strict';

  const ADVANCE_CAT = '福委墊款';
  const DEPT_QTY = 3; // 跟 apps-script/Orders.gs 一樣
  const ORDER_MATCH_MIN = 30; // 訂單時間和刷卡時間差 30 分鐘內（實測 momo 兩邊時間一樣，2026/12/13）
  const RECONCILE_MIN = 2 * 24 * 60;
  const CTBC_CARDS = ['0564', '3638'];
  // 用＋記的中信卡從 Apps Script v10 開始才會跟通知信合併；這之前記的不算「對不上帳」
  const MANUAL_MERGE_SINCE = Date.UTC(2026, 11, 12, 16, 0); // 2026/12/13 00:00 台灣時間

  function minutesOf(s) {
    const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000 : NaN;
  }

  /** 全形轉半形、小寫：中信的店名是「富邦ｍｏｍｏ－ＥＣ」 */
  const norm = (s) => String(s || '').normalize('NFKC').toLowerCase();
  const SHOP_WORDS = { momo: ['momo'] };

  /** 這筆交易是不是這家網購的 */
  function isShop(t, shop) {
    const words = SHOP_WORDS[shop] || [shop];
    const names = [t.merchant, t.merchantRaw, t.emailMerchant].map(norm);
    return words.some((w) => names.some((n) => n.includes(w)));
  }

  /**
   * 找這筆交易對應的網購訂單：同一家、時間差 30 分鐘內，取最近的。
   * @param {Object} t
   * @param {Object<string, {shop, date, items}>|null} orders  Firebase /orders
   */
  function matchOrder(t, orders) {
    if (!t || !orders) return null;
    const tm = minutesOf(t.date);
    if (!Number.isFinite(tm)) return null;
    let best = null;
    let gap = Infinity;
    for (const [id, o] of Object.entries(orders)) {
      if (!o || !isShop(t, o.shop)) continue;
      const g = Math.abs(minutesOf(o.date) - tm);
      if (g <= ORDER_MATCH_MIN && g < gap) { best = { id, ...o }; gap = g; }
    }
    return best;
  }

  const looksDept = (o) => !!o && (o.items || []).some((it) => Number(it && it.qty) >= DEPT_QTY);

  /** 對不上帳：Apple Pay、或 v10 之後用＋記的中信卡，超過 2 天還沒合併 */
  function needsReconcile(t, now) {
    if (!t || t.merged) return false;
    const old = minutesOf(t.date) < minutesOf(now) - RECONCILE_MIN;
    if (!old) return false;
    if (t.source === 'applepay') return true;
    return t.source === 'manual' && CTBC_CARDS.includes(String(t.card)) && Number(t.createdAt) >= MANUAL_MERGE_SINCE;
  }

  /**
   * @param {Object[]} txns   最近的交易（App 給最近 60 天的）
   * @param {Object|null} orders
   * @param {string} now      台灣時間 'YYYY-MM-DDTHH:mm'
   * @return {{kind: 'dept'|'reconcile'|'other', txn: Object, order?: Object}[]}  新的在前
   */
  function questions(txns, orders, now) {
    const out = [];
    for (const t of txns || []) {
      if (!t || t.confirmed) continue;
      const isAdv = t.category === ADVANCE_CAT;
      const o = isAdv ? null : matchOrder(t, orders);
      if (o && looksDept(o)) out.push({ kind: 'dept', txn: t, order: o });
      else if (needsReconcile(t, now)) out.push({ kind: 'reconcile', txn: t });
      else if (t.category === '其他') out.push({ kind: 'other', txn: t });
    }
    return out.sort((a, b) => String(b.txn.date).localeCompare(String(a.txn.date)));
  }

  /** 品項的一行說明：「科克蘭 三層抽取式衛生紙… ×4」 */
  function itemsText(o, max) {
    const items = (o && o.items) || [];
    const n = max || 2;
    const s = items.slice(0, n).map((it) => `${String(it.name).replace(/^【[^】]*】/, '').slice(0, 24)}${it.qty > 1 ? ` ×${it.qty}` : ''}`).join('、');
    return items.length > n ? `${s} 等 ${items.length} 樣` : s;
  }

  root.SpendConfirm = { DEPT_QTY, ORDER_MATCH_MIN, MANUAL_MERGE_SINCE, CTBC_CARDS, isShop, matchOrder, looksDept, needsReconcile, questions, itemsText };
})(typeof window !== 'undefined' ? window : globalThis);
