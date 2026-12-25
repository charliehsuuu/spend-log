/**
 * 自動分類（SPEC 第 7 節）。純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 *
 * 判斷順序：
 *   1. 使用者自訂規則（Firebase /users/{uid}/rules，店名包含 keyword）
 *   2. 預設關鍵字（DEFAULT_KEYWORDS，放在 PrivateRules.gs，不進 GitHub）
 *   3. 商店類型對照（STORE_TYPE_MAP）；沒見過的商店類型 →「其他」並回報 unknownStoreType
 * 同一層有多個關鍵字命中時，取最長的那個（比較精確）。英文不分大小寫，全形半形視為相同（v20：中信寫「富邦ｍｏｍｏ－ＥＣ」）。
 */

// 「特殊」（第 4 階段）：修車這種不常發生的大筆錢，由 Charlie 自己在 App 選，自動分類不會用到
// 「孝親費」（2026/12/08）：給爸媽的錢，Charlie 自己記或設成固定支出（每月自動記）
// 「交際費」（2026/12/19）：請客、送禮、應酬；Charlie 自己選或用分類規則
// 「娛樂」（2026/12/25）：KTV、電影、遊樂；銀行的「休閒/娛樂/繳費」會歸到這裡，也可以自己選
const CATEGORY_LIST = ['餐飲', '加油', '交通', '停車／監理', '購物', '日用', '數位／訂閱', '分期', '醫療', '房貸', '保險', '利息', '孝親費', '交際費', '娛樂', '特殊', '其他'];

// 商店類型對照（2026/12/02 依 9～11 月資料補了三條；交通汽修/停車、生活繳費/外送/電商 範圍太雜，不對照）
const STORE_TYPE_MAP = {
  '餐飲美食': '餐飲',
  '百貨賣場/精品服飾': '購物',
  '量販超市/食品': '日用',
  '醫療/繳費': '醫療',
  '醫療美容/繳費': '醫療', // v20
  '休閒/娛樂/繳費': '娛樂', // v20：店名認不出來才會看類型（休息站也被銀行歸在這類，所以店名關鍵字優先）
};

/**
 * @param {string} merchant
 * @param {string} storeType
 * @param {{keyword: string, category: string}[]} userRules
 * @param {Object<string, string[]>=} defaultKeywords  分類 → 關鍵字清單；省略時用 PrivateRules.gs 的 DEFAULT_KEYWORDS
 * @return {{category: string, by: string, keyword: string, unknownStoreType: boolean}}
 */
function classifyTxn(merchant, storeType, userRules, defaultKeywords) {
  const name = foldName_(merchant);

  const user = bestKeywordMatch_(name, (userRules || [])
    .filter((r) => r && r.keyword && CATEGORY_LIST.indexOf(r.category) >= 0)
    .map((r) => ({ keyword: String(r.keyword), category: r.category })));
  if (user) return { category: user.category, by: 'user', keyword: user.keyword, unknownStoreType: false };

  const defaults = defaultKeywords || (typeof DEFAULT_KEYWORDS !== 'undefined' ? DEFAULT_KEYWORDS : {});
  const pairs = [];
  Object.keys(defaults).forEach((cat) => {
    if (CATEGORY_LIST.indexOf(cat) < 0) return;
    (defaults[cat] || []).forEach((kw) => pairs.push({ keyword: String(kw), category: cat }));
  });
  const def = bestKeywordMatch_(name, pairs);
  if (def) return { category: def.category, by: 'default', keyword: def.keyword, unknownStoreType: false };

  const st = String(storeType || '').trim();
  if (st && Object.prototype.hasOwnProperty.call(STORE_TYPE_MAP, st)) {
    return { category: STORE_TYPE_MAP[st], by: 'storeType', keyword: '', unknownStoreType: false };
  }
  return { category: '其他', by: 'none', keyword: '', unknownStoreType: !!st };
}

/** 比對用：全形轉半形、轉小寫 */
function foldName_(s) {
  return String(s || '').normalize('NFKC').trim().toLowerCase();
}

function bestKeywordMatch_(lowerName, pairs) {
  let best = null;
  for (const p of pairs) {
    const kw = foldName_(p.keyword);
    if (!kw || lowerName.indexOf(kw) < 0) continue;
    if (!best || kw.length > foldName_(best.keyword).length) best = p;
  }
  return best;
}

/** Firebase key 不能有 . # $ [ ] /：換成全形（例：交通汽修/停車 → 交通汽修／停車） */
function toFirebaseKey(s) {
  const map = { '.': '．', '#': '＃', '$': '＄', '[': '［', ']': '］', '/': '／' };
  return String(s).replace(/[.#$\[\]\/]/g, (c) => map[c]);
}
