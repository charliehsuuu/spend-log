/**
 * 首頁「🔔 請你確認」（2A，2026/12/13 Charlie）：App 自動判斷，判斷不出來的才問。純函式：App 和 tests/run.js 共用。
 *
 * 預設全部算個人消費、自動記，不問。只問兩種很少發生的（同一筆只問一次）：
 *   dept      看起來像部門開銷：配到的網購訂單裡，同一樣東西買 3 件以上 →「這是福委墊款嗎？是／不是」
 *   reconcile 對不上帳：Apple Pay、或用＋記的中信卡，超過 2 天還沒跟銀行通知信合併
 *   fee       信用卡年費（1.11.0，2026/12/19 Charlie）：打電話給銀行通常可以免收 → 附客服電話，按「已處理」就不再出現
 * 分類「其他」不問（1.10.1，2026/12/13 Charlie：太多筆、花時間；反正算個人消費）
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

  // 年費提醒（1.11.0）：卡 → 銀行和客服電話。電話抄自各家帳單上印的客服專線（2026/12/19）
  const FEE_BANKS = {
    ctbc: { name: '中信', tel: '02-2745-8080' }, // 中信帳單：0800-024-365 按 1 或（02）2745-8080（手機請撥）
    esun: { name: '玉山', tel: '02-2182-1313' }, // 玉山帳單
    fubon: { name: '富邦', tel: '02-8751-1313' }, // 富邦帳單：02-8751-1313；0800-099-799
  };
  const CARD_BANK = { '0564': 'ctbc', '3638': 'ctbc', esun: 'esun', fubon_card: 'fubon' };

  /** 是不是信用卡年費：店名有「年費」、金額是正的（退回的年費是負的，不用提醒） */
  function isAnnualFee(t) {
    if (!t || !(Number(t.amount) > 0)) return false;
    return [t.merchant, t.merchantRaw, t.emailMerchant].some((n) => norm(n).includes('年費'));
  }

  /** 年費要打給哪家銀行：{ name, tel }；卡別不明就 null */
  const feeBank = (t) => FEE_BANKS[CARD_BANK[String(t && t.card)]] || null;

  const looksDept = (o) => !!o && (o.items || []).some((it) => Number(it && it.qty) >= DEPT_QTY);

  /** 對不上帳：Apple Pay、中信刷卡通知、或 v10 之後用＋記的中信卡，超過 2 天還沒跟中信通知信合併 */
  function needsReconcile(t, now) {
    if (!t || t.merged) return false;
    const old = minutesOf(t.date) < minutesOf(now) - RECONCILE_MIN;
    if (!old) return false;
    if (t.source === 'applepay') return t.card === 'unknown' || CTBC_CARDS.includes(String(t.card)); // 有隔天通知信的只有中信卡
    if (t.source === 'push') return t.card === 'ctbc'; // v14：中信刷卡通知記的，隔天通知信該補上
    return t.source === 'manual' && CTBC_CARDS.includes(String(t.card)) && Number(t.createdAt) >= MANUAL_MERGE_SINCE;
  }

  /**
   * @param {Object[]} txns   最近的交易（App 給最近 60 天的）
   * @param {Object|null} orders
   * @param {string} now      台灣時間 'YYYY-MM-DDTHH:mm'
   * @return {{kind: 'fee'|'dept'|'reconcile', txn: Object, order?: Object}[]}  新的在前
   */
  function questions(txns, orders, now) {
    const out = [];
    for (const t of txns || []) {
      if (!t || t.confirmed) continue;
      if (isAnnualFee(t)) { out.push({ kind: 'fee', txn: t }); continue; }
      const isAdv = t.category === ADVANCE_CAT;
      const o = isAdv ? null : matchOrder(t, orders);
      if (o && looksDept(o)) out.push({ kind: 'dept', txn: t, order: o });
      else if (needsReconcile(t, now)) out.push({ kind: 'reconcile', txn: t });
    }
    return out.sort((a, b) => String(b.txn.date).localeCompare(String(a.txn.date)));
  }

  // ===== 捷運「金額待確認」（1.16.0，2026/12/27 Charlie）=====
  // iPhone 感應進出站時沒有店名、沒有金額，只在 meta/noMerchantTaps 留時間；車資要等中信隔天凌晨合成一筆入帳。
  // 這裡只算「哪一天要先顯示待確認」，不寫帳本：那天的捷運入帳一出現，就自動不顯示了。
  const METRO_TRIP_MIN = 150; // 進站到出站最多隔多久算同一趟（跟 apps-script/Metro.gs 一樣）
  const METRO_DAY_START_MIN = 4 * 60; // 凌晨 4 點前算前一天
  const METRO_ASK_MIN = 3 * 24 * 60; // 搭完 3 天還沒入帳 → 請你確認

  const pad2 = (x) => String(x).padStart(2, '0');
  /** 'YYYY-MM-DDTHH:mm' → 算哪一天的捷運 */
  function metroDay(at) {
    const d = new Date((minutesOf(at) - METRO_DAY_START_MIN) * 60000);
    return Number.isFinite(d.getTime()) ? `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` : '';
  }

  /** 是不是捷運車資（銀行寫的店名、系統或自己記的「台北捷運」）；「美芝城 捷運新埔」這種店名不算 */
  function isMetroTxn(t) {
    return !!t && (t.metroGuess === true || /^台北捷運/.test(t.merchant || '')
      || [t.merchant, t.merchantRaw, t.emailMerchant].some((n) => /[臺台]北大眾捷運/.test(n || '')));
  }

  /**
   * 搭了捷運、還沒有金額的日子（一天一筆，新的在前）。
   * @param {Object|null} taps     /meta/noMerchantTaps
   * @param {Object[]} txns        最近的交易
   * @param {Object|null} notMetro /meta/notMetro：{ 日期: 回答「不是捷運」時那天最後一次感應的時間 }
   * @param {string} now           台灣時間
   * @param {Object=} isMetro       /meta/isMetro（1.16.1）：{ 日期: 回答「是捷運」時那天最後一次感應的時間 }；之後又搭才再問
   * @return {{day, date, trips: {in: string, out: string}[], lastAt: string, ask: boolean, sure: boolean}[]}  out 空的 = 少感應到一次
   */
  function metroPending(taps, txns, notMetro, now, isMetro) {
    const yes = isMetro || {};
    const known = {};
    (txns || []).forEach((t) => { if (isMetroTxn(t)) known[metroDay(t.date)] = true; });
    const days = {};
    Object.values(taps || {})
      .filter((x) => x && !x.hasAmount && Number.isFinite(minutesOf(x.at)))
      .map((x) => x.at).sort()
      .forEach((at) => {
        const day = metroDay(at);
        if (known[day] || (notMetro && notMetro[day] && at <= notMetro[day] && !(at <= yes[day]))) return; // 已經說「是捷運」的那幾次留著
        const trips = (days[day] = days[day] || []);
        const last = trips[trips.length - 1];
        if (last && !last.out && minutesOf(at) - minutesOf(last.in) <= METRO_TRIP_MIN) last.out = at;
        else trips.push({ in: at, out: '' });
      });
    return Object.keys(days).sort().reverse().map((day) => {
      // 剛進站、還沒出站 → 先不算；超過 150 分鐘沒有出站 → 少感應到一次，照樣算一趟
      const trips = days[day].filter((t) => t.out || minutesOf(now) - minutesOf(t.in) > METRO_TRIP_MIN);
      if (!trips.length) return null;
      const last = trips[trips.length - 1];
      const lastAt = last.out || last.in;
      return { day, date: lastAt.slice(0, 10) === day ? lastAt : `${day}T23:59`, trips, lastAt, ask: minutesOf(now) - minutesOf(lastAt) > METRO_ASK_MIN, sure: lastAt <= yes[day] };
    }).filter(Boolean);
  }

  /** 品項的一行說明：「科克蘭 三層抽取式衛生紙… ×4」 */
  function itemsText(o, max) {
    const items = (o && o.items) || [];
    const n = max || 2;
    const s = items.slice(0, n).map((it) => `${String(it.name).replace(/^【[^】]*】/, '').slice(0, 24)}${it.qty > 1 ? ` ×${it.qty}` : ''}`).join('、');
    return items.length > n ? `${s} 等 ${items.length} 樣` : s;
  }

  root.SpendConfirm = { DEPT_QTY, ORDER_MATCH_MIN, MANUAL_MERGE_SINCE, CTBC_CARDS, FEE_BANKS, isShop, matchOrder, looksDept, needsReconcile, isAnnualFee, feeBank, questions, itemsText, metroPending, isMetroTxn };
})(typeof window !== 'undefined' ? window : globalThis);
