/**
 * 三餐提醒（SPEC 第 8 節、第 9 節 1.7.0）。純函式：App（index.html）和電腦上的測試（tests/run.js）共用。
 *
 * 某一餐的時段裡沒有任何一筆「餐飲」→ 打開 App 時問 Charlie 那一餐怎麼了（禮券、沒吃、現金忘了記、其他）。
 * - 只問前一天以前的：中信通知信是每天一封、隔天 11～15 點才寄到，當天問會誤會。
 * - 那天的通知信已經讀進來，或已經是隔天 16:00 以後，才算「資料齊了」可以問。
 * - 只往回問 7 天；從 START_DAY 開始算。
 */
(function (root) {
  'use strict';

  /** 三餐時段（台灣時間，小時）：00:00～04:59 算前一天的晚餐（宵夜） */
  const SLOTS = [
    { id: 'breakfast', label: '早餐', from: 5, time: '08:00' }, // 05:00～10:59
    { id: 'lunch', label: '午餐', from: 11, time: '12:00' }, // 11:00～15:59
    { id: 'dinner', label: '晚餐', from: 16, time: '19:00' }, // 16:00～隔天 04:59
  ];
  const MEAL_CAT = '餐飲';
  const START_DAY = '2026-12-11'; // 1.7.0 上線前一天；更早的不問（2026/12/12 Charlie 同意）
  const LOOKBACK_DAYS = 7;
  const SETTLE_HOUR = 16; // 隔天幾點以後，就算沒有通知信也當作資料齊了
  const NOTE_MAX = 50;
  /** 回答選項；id 是 Firebase /users/{uid}/meals/{日期}/{餐}/reason（Security Rules 也只收這幾個） */
  const REASONS = [
    { id: 'voucher', label: '用禮券付了' },
    { id: 'skipped', label: '真的沒吃' },
    { id: 'cash', label: '用現金付了，忘了記' },
    { id: 'other', label: '其他' },
  ];

  const pad = (n) => String(n).padStart(2, '0');

  /** 'YYYY-MM-DD' 加減天數 */
  function shiftDay(day, n) {
    const [y, m, d] = String(day).split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }

  /** 'YYYY-MM-DDTHH:mm' 算哪一天的哪一餐 → { day, slot }；格式不對回 null */
  function mealSlotOf(date) {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):\d{2}/.exec(String(date));
    if (!m) return null;
    const h = Number(m[2]);
    if (h < SLOTS[0].from) return { day: shiftDay(m[1], -1), slot: 'dinner' };
    if (h < SLOTS[1].from) return { day: m[1], slot: 'breakfast' };
    if (h < SLOTS[2].from) return { day: m[1], slot: 'lunch' };
    return { day: m[1], slot: 'dinner' };
  }

  /** 設定 → 三餐提醒的開關；沒設定的餐預設開 */
  function resolvePrefs(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    SLOTS.forEach((s) => { out[s.id] = r[s.id] !== false; });
    return out;
  }

  /** 中信通知信讀進來的交易（Email 匯入，或 Apple Pay 已經跟通知信合併） */
  const fromEmail = (t) => t && (t.source === 'email' || t.merged === true);

  /** 那天的資料齊了沒：那天已經有通知信讀進來，或已經過了隔天 16:00 */
  function daySettled(day, now, txns) {
    if (String(now) >= `${shiftDay(day, 1)}T${pad(SETTLE_HOUR)}:00`) return true;
    return (txns || []).some((t) => fromEmail(t) && String(t.date).slice(0, 10) === day);
  }

  /** 要往回看的第一天（含）：7 天前和 START_DAY 取晚的 */
  function firstDay(now) {
    const a = shiftDay(String(now).slice(0, 10), -LOOKBACK_DAYS);
    return a > START_DAY ? a : START_DAY;
  }

  /**
   * 要問的餐：從 firstDay 到昨天，資料齊了、那一餐有開、時段裡沒有餐飲、還沒回答過。
   * @param {string} now      'YYYY-MM-DDTHH:mm'（台灣時間）
   * @param {{date, category, source, merged}[]} txns  firstDay 00:00 到現在的交易
   * @param {Object=} answers  /users/{uid}/meals：{ 'YYYY-MM-DD': { breakfast: {reason…} } }
   * @param {Object=} prefs    /users/{uid}/mealPrefs
   * @return {{day: string, slot: string, label: string, time: string}[]}  舊的在前，同一天照早午晚
   */
  function missingMeals(now, txns, answers, prefs) {
    const today = String(now).slice(0, 10);
    const on = resolvePrefs(prefs);
    const ans = answers && typeof answers === 'object' ? answers : {};
    const ate = {};
    (txns || []).forEach((t) => {
      if (!t || t.category !== MEAL_CAT) return;
      const s = mealSlotOf(t.date);
      if (s) ate[`${s.day}|${s.slot}`] = true;
    });
    const out = [];
    for (let day = firstDay(now); day < today; day = shiftDay(day, 1)) {
      if (!daySettled(day, now, txns)) continue;
      SLOTS.forEach((s) => {
        if (!on[s.id] || ate[`${day}|${s.id}`]) return;
        if (ans[day] && ans[day][s.id]) return;
        out.push({ day, slot: s.id, label: s.label, time: s.time });
      });
    }
    return out;
  }

  /**
   * 要寫進 Firebase 的回答（at 由呼叫端放 serverTimestamp）；不合格回 null
   * @param {string} reason  REASONS 的 id
   * @param {string=} note   選「其他」時打的字（必填，最多 50 字）
   */
  function answerOf(reason, note) {
    if (!REASONS.some((r) => r.id === reason)) return null;
    if (reason !== 'other') return { reason };
    const text = String(note || '').trim().slice(0, NOTE_MAX);
    return text ? { reason, note: text } : null;
  }

  root.SpendMeals = { SLOTS, MEAL_CAT, START_DAY, LOOKBACK_DAYS, SETTLE_HOUR, NOTE_MAX, REASONS, shiftDay, mealSlotOf, resolvePrefs, daySettled, firstDay, missingMeals, answerOf };
})(typeof window !== 'undefined' ? window : globalThis);
