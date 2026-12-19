/**
 * 花費提醒（SPEC 第 8 節、第 9 節第 4 階段）。純函式：App（index.html）和電腦上的測試（tests/run.js）共用。
 *
 * 首頁圓餅圖下面分三塊：
 *   1. 可以控制的花費：有每月預算，花太快／快用完／超過會提醒（餐飲；購物・日用）
 *   2. 固定支出：房貸、保險、利息，只顯示合計和占比（分期、App 訂閱不算，2026/12/02 Charlie 決定）
 *   3. 特殊支出：分類「特殊」（修車這種不常發生、沒辦法預測的大筆錢），只列出來，不算進預算
 *   另外：福委墊款（不算個人消費）、加油（1.13.0，單獨整理，跟上個月比）
 *
 * 中信通知信隔天下午才到，所以「花太快」用到昨天為止的金額算速度（今天的還不完整）。
 */
(function (root) {
  'use strict';

  /** 有預算的項目；id 是 Firebase /users/{uid}/budgets/{id} 的 key */
  const BUDGET_ITEMS = [
    { id: 'food', label: '餐飲', emoji: '🍜', cats: ['餐飲'], amount: 7000, note: '' },
    { id: 'shop', label: '購物・日用', emoji: '🛍️', cats: ['購物', '日用'], amount: 4000, note: '衣服、生活用品、網購' },
  ];
  const FIXED_CATS = ['房貸', '保險', '利息']; // 分期、數位／訂閱不算固定支出（2026/12/02 Charlie）
  const SPECIAL_CAT = '特殊';
  // 福委墊款（1.9.0，2026/12/13 Charlie）：幫部門先墊、之後請款的錢，不是個人消費 → 總額、圓餅圖、預算、固定支出都不算
  const ADVANCE_CAT = '福委墊款';
  const isAdvance = (t) => !!t && t.category === ADVANCE_CAT;
  const personal = (list) => (list || []).filter((t) => !isAdvance(t));
  const NEAR_RATIO = 0.8; // 用掉八成 →「快用完」
  const PACE_MIN_DAYS = 5; // 月初資料太少，前 5 天不判斷「花太快」
  const MAX_BUDGET = 1000000;

  const amountOf = (t) => Math.round(Number(t && t.amount) || 0);
  const sum = (list) => list.reduce((s, t) => s + amountOf(t), 0);
  const fmt = (n) => Math.round(n).toLocaleString('en-US');

  function daysInMonth(ym) {
    const [y, m] = String(ym).split('-').map(Number);
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }

  /** Firebase 存的設定 + 預設值。存的金額不合理就用預設；on === false 才算關掉 */
  function resolveBudgets(saved) {
    const s = saved && typeof saved === 'object' ? saved : {};
    return BUDGET_ITEMS.map((b) => {
      const v = s[b.id] && typeof s[b.id] === 'object' ? s[b.id] : {};
      const n = Math.round(Number(v.amount));
      const amount = Number.isFinite(n) && n > 0 && n <= MAX_BUDGET ? n : b.amount;
      return { ...b, cats: [...b.cats], amount, on: v.on !== false };
    });
  }

  /**
   * 一個預算項目的狀態。
   * @param {number} spent             這個月到現在（含今天）的金額
   * @param {number} spentBeforeToday  到昨天為止的金額（算速度用）
   * @param {number} budget            每月預算
   * @param {string} ym                看的是哪個月 'YYYY-MM'
   * @param {string} today             今天 'YYYY-MM-DD'（台灣時間）
   * @return {{level: 'ok'|'fast'|'near'|'over', past: boolean, spent: number, budget: number, pct: number,
   *           left: number, over: number, projected: number, perDayLeft: number, daysLeft: number}}
   */
  function budgetStatus(spent, spentBeforeToday, budget, ym, today) {
    const base = { spent, budget, pct: budget > 0 ? spent / budget : 0, left: budget - spent, over: Math.max(0, spent - budget), projected: spent, perDayLeft: 0, daysLeft: 0 };
    const thisYm = String(today).slice(0, 7);
    if (ym < thisYm) return { ...base, level: spent > budget ? 'over' : 'ok', past: true }; // 過去的月份：結算
    if (ym > thisYm) return { ...base, level: 'ok', past: false };

    const dim = daysInMonth(ym);
    const day = Number(String(today).slice(8, 10));
    const elapsed = day - 1; // 到昨天為止過了幾天
    const daysLeft = dim - day + 1; // 含今天還剩幾天
    const projected = elapsed > 0 ? Math.round((spentBeforeToday / elapsed) * dim) : spent;
    const perDayLeft = base.left > 0 ? Math.floor(base.left / daysLeft) : 0;
    let level = 'ok';
    if (spent > budget) level = 'over';
    else if (spent * 100 >= budget * Math.round(NEAR_RATIO * 100)) level = 'near'; // 整數比較，避免小數誤差
    else if (elapsed >= PACE_MIN_DAYS && projected > budget) level = 'fast';
    return { ...base, level, past: false, projected, perDayLeft, daysLeft };
  }

  /** 狀態的一句話（首頁顯示） */
  function statusText(st) {
    if (st.past) return st.level === 'over' ? `這個月超過預算 ${fmt(st.over)} 元` : `在預算內，剩下 ${fmt(st.left)} 元`;
    switch (st.level) {
      case 'over':
        return `已經超過預算 ${fmt(st.over)} 元`;
      case 'near':
        return `已經用掉 ${Math.floor((st.spent * 100) / st.budget)}%，還剩 ${fmt(st.left)} 元；接下來每天 ${fmt(st.perDayLeft)} 元以內`;
      case 'fast':
        return `花太快：照這個速度月底約 ${fmt(st.projected)} 元，會超過 ${fmt(st.projected - st.budget)} 元。接下來每天 ${fmt(st.perDayLeft)} 元以內就不會超過`;
      default:
        return st.daysLeft ? `正常，還剩 ${fmt(st.left)} 元（每天約 ${fmt(st.perDayLeft)} 元）` : '正常';
    }
  }

  /**
   * 一個月的花費提醒資料。
   * @param {{date: string, amount: number, category: string}[]} txns  這個月的交易（多給的會被濾掉）
   * @param {string} ym     'YYYY-MM'
   * @param {string} today  'YYYY-MM-DD'（台灣時間）
   * @param {Object=} saved Firebase /users/{uid}/budgets
   */
  function summarizeMonth(txns, ym, today, saved) {
    const list = personal(txns).filter((t) => t && String(t.date).slice(0, 7) === ym);
    const total = sum(list);
    const budgets = resolveBudgets(saved).filter((b) => b.on).map((b) => {
      const mine = list.filter((t) => b.cats.includes(t.category));
      const before = mine.filter((t) => String(t.date).slice(0, 10) < today);
      return { ...b, ...budgetStatus(sum(mine), sum(before), b.amount, ym, today) };
    });
    const fixedItems = FIXED_CATS
      .map((cat) => ({ cat, amount: sum(list.filter((t) => t.category === cat)) }))
      .filter((x) => x.amount !== 0);
    const fixedTotal = fixedItems.reduce((s, x) => s + x.amount, 0);
    const special = list.filter((t) => t.category === SPECIAL_CAT).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const levels = budgets.map((b) => b.level);
    const worst = levels.includes('over') ? 'bad' : levels.includes('near') || levels.includes('fast') ? 'warn' : 'ok';
    return {
      ym,
      count: list.length,
      total,
      budgets,
      worst,
      fixed: { items: fixedItems, total: fixedTotal, share: total > 0 ? fixedTotal / total : 0 },
      special: { items: special, total: sum(special) },
    };
  }

  /**
   * 首頁「福委墊款」那一塊。
   * @param {Object[]} allAdvances  所有月份的福委墊款（Firebase 用 category 查出來的）；還沒讀到可以給 null
   * @param {Object[]} monthTxns    看的這個月的交易
   * @param {string} ym             'YYYY-MM'
   * @return {{pending: {items, total}, done: {items, total}}}
   *   pending：還沒請款的，不分月份（上個月墊的沒拿回來也要一直看到）
   *   done：這個月墊、已經請款的
   */
  function advanceSummary(allAdvances, monthTxns, ym) {
    const byDate = (a, b) => String(a.date).localeCompare(String(b.date));
    // 兩個來源可能有同一筆（這個月的），用 id 去重；這個月的資料比較新，優先
    const map = new Map();
    for (const t of allAdvances || []) if (isAdvance(t)) map.set(t.id, t);
    for (const t of monthTxns || []) if (isAdvance(t)) map.set(t.id, t);
    const all = [...map.values()];
    // 這個月的交易裡已經不是福委墊款的（剛改掉分類），不要從舊的查詢結果殘留
    const monthIds = new Set((monthTxns || []).map((t) => t.id));
    const monthAdv = new Set((monthTxns || []).filter(isAdvance).map((t) => t.id));
    const live = all.filter((t) => !monthIds.has(t.id) || monthAdv.has(t.id));
    const pending = live.filter((t) => !t.reimbursed).sort(byDate);
    const done = live.filter((t) => t.reimbursed && String(t.date).slice(0, 7) === ym).sort(byDate);
    return { pending: { items: pending, total: sum(pending) }, done: { items: done, total: sum(done) } };
  }

  // 加油（1.13.0，2026/12/19 Charlie）：首頁單獨一張卡片，沒加油的月份也顯示
  const FUEL_CAT = '加油';
  const isFuel = (t) => !!t && t.category === FUEL_CAT;

  /**
   * 首頁「⛽ 加油」卡片：看的這個月加了幾次、花多少，跟上個月比，還有上次在哪裡加。
   * @param {Object[]} allFuel    所有月份分類「加油」的交易（Firebase 用 category 查出來的）；還沒讀到可以給 null
   * @param {Object[]} monthTxns  看的這個月的交易（比較新，優先）
   * @param {string} ym           'YYYY-MM'
   * @return {{ym: string, count: number, total: number, prev: {ym: string, count: number, total: number}, last: Object|null}}
   *   count 只算金額大於 0 的（退款不算一次）；total 含退款
   */
  function fuelSummary(allFuel, monthTxns, ym) {
    const map = new Map();
    for (const t of allFuel || []) if (isFuel(t)) map.set(t.id, t);
    for (const t of monthTxns || []) if (isFuel(t)) map.set(t.id, t);
    // 這個月的交易裡已經不是加油的（剛改掉分類），不要從舊的查詢結果殘留
    const monthIds = new Set((monthTxns || []).map((t) => t.id));
    const monthFuel = new Set((monthTxns || []).filter(isFuel).map((t) => t.id));
    const live = [...map.values()].filter((t) => !monthIds.has(t.id) || monthFuel.has(t.id));
    const stat = (m) => {
      const list = live.filter((t) => String(t.date).slice(0, 7) === m);
      return { ym: m, count: list.filter((t) => amountOf(t) > 0).length, total: sum(list) };
    };
    const last = live
      .filter((t) => amountOf(t) > 0 && String(t.date).slice(0, 7) <= ym)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0] || null;
    return { ...stat(ym), prev: stat(prevMonth(ym)), last };
  }

  /** 'YYYY-MM' 的上一個月 */
  function prevMonth(ym) {
    const [y, m] = String(ym).split('-').map(Number);
    const t = y * 12 + (m - 1) - 1;
    return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
  }

  /** ym 往前 n 個月（n=1 就是上個月） */
  function monthsBefore(ym, n) {
    let m = ym;
    for (let i = 0; i < n; i++) m = prevMonth(m);
    return m;
  }

  // 首頁分類清單的「每月平均」（1.13.0，2026/12/19 Charlie）
  const AVG_MONTHS = 6;

  /**
   * 每一類每月平均花多少：看的這個月以前的月份，最多 6 個月；這個月還沒過完，不算。
   * 只算 App 有資料的月份（資料從 2026/09 開始）；有資料的月份裡這一類沒花錢就算 0。福委墊款不算。
   * @param {Object[]} hist  這個月以前的交易（多給的會被濾掉）
   * @param {string} ym      'YYYY-MM'，看的這個月
   * @return {{months: string[], avg: Object<string, number>}}  months 舊到新；avg 沒有的類別就是之前沒花過
   */
  function monthlyAverages(hist, ym, maxMonths = AVG_MONTHS) {
    const span = [];
    for (let i = maxMonths; i >= 1; i--) span.push(monthsBefore(ym, i));
    const list = personal(hist).filter((t) => t && span.includes(String(t.date).slice(0, 7)));
    const months = span.filter((m) => list.some((t) => String(t.date).slice(0, 7) === m));
    const totals = {};
    for (const t of list) totals[t.category] = (totals[t.category] || 0) + amountOf(t);
    const avg = {};
    if (months.length) for (const [c, v] of Object.entries(totals)) avg[c] = Math.round(v / months.length);
    return { months, avg };
  }

  /** ['2026-09','2026-10','2026-11'] →「9～11 月」；跨年 →「2026/12～2027/2」；一個月 →「11 月」 */
  function monthRangeText(months) {
    if (!months || !months.length) return '';
    const a = months[0];
    const z = months[months.length - 1];
    const mo = (m) => Number(m.slice(5, 7));
    if (a === z) return `${mo(a)} 月`;
    if (a.slice(0, 4) === z.slice(0, 4)) return `${mo(a)}～${mo(z)} 月`;
    return `${a.slice(0, 4)}/${mo(a)}～${z.slice(0, 4)}/${mo(z)}`;
  }

  const STATEMENT_DAY = 10; // 玉山帳單每月 10 號左右寄到

  /**
   * 玉山帳單提醒：每月 10 號以後，上個月的玉山帳單還沒匯入 → 首頁顯示「該記了」卡片。
   * @param {string} today      'YYYY-MM-DD'（台灣時間）
   * @param {Object=} imported  Firebase /users/{uid}/meta/statements（key 例：esun_202611）
   * @return {{bank: string, ym: string, month: number, key: string} | null}
   */
  function statementReminder(today, imported) {
    if (!(Number(String(today).slice(8, 10)) >= STATEMENT_DAY)) return null;
    const ym = prevMonth(String(today).slice(0, 7));
    const key = 'esun_' + ym.replace('-', '');
    const done = imported && typeof imported === 'object' && Object.prototype.hasOwnProperty.call(imported, key);
    return done ? null : { bank: 'esun', ym, month: Number(ym.slice(5, 7)), key };
  }

  root.SpendBudget = { BUDGET_ITEMS, FIXED_CATS, SPECIAL_CAT, ADVANCE_CAT, isAdvance, personal, advanceSummary, NEAR_RATIO, PACE_MIN_DAYS, MAX_BUDGET, STATEMENT_DAY, daysInMonth, resolveBudgets, budgetStatus, statusText, summarizeMonth, prevMonth, statementReminder, FUEL_CAT, isFuel, fuelSummary, AVG_MONTHS, monthsBefore, monthlyAverages, monthRangeText };
})(typeof window !== 'undefined' ? window : globalThis);
