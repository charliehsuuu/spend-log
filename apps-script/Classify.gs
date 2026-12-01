/**
 * 自動分類（SPEC 第 7 節）。純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 *
 * 判斷順序：
 *   1. 使用者自訂規則（Firebase /users/{uid}/rules，店名包含 keyword）
 *   2. 預設關鍵字（DEFAULT_KEYWORDS，放在 PrivateRules.gs，不進 GitHub）
 *   3. 商店類型對照（STORE_TYPE_MAP）；沒見過的商店類型 →「其他」並回報 unknownStoreType
 * 同一層有多個關鍵字命中時，取最長的那個（比較精確）。英文不分大小寫。
 */

const CATEGORY_LIST = ['餐飲', '加油', '交通', '停車／監理', '購物', '日用', '數位／訂閱', '分期', '醫療', '房貸', '保險', '利息', '其他'];

// 【待補】完整對照表：SPEC 說累積一個月再補，目前只確定這一條。
const STORE_TYPE_MAP = {
  '餐飲美食': '餐飲',
};

/**
 * @param {string} merchant
 * @param {string} storeType
 * @param {{keyword: string, category: string}[]} userRules
 * @param {Object<string, string[]>=} defaultKeywords  分類 → 關鍵字清單；省略時用 PrivateRules.gs 的 DEFAULT_KEYWORDS
 * @return {{category: string, by: string, keyword: string, unknownStoreType: boolean}}
 */
function classifyTxn(merchant, storeType, userRules, defaultKeywords) {
  const name = String(merchant || '').toLowerCase();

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

function bestKeywordMatch_(lowerName, pairs) {
  let best = null;
  for (const p of pairs) {
    const kw = p.keyword.trim().toLowerCase();
    if (!kw || lowerName.indexOf(kw) < 0) continue;
    if (!best || kw.length > best.keyword.trim().length) best = p;
  }
  return best;
}

/** Firebase key 不能有 . # $ [ ] /：換成全形（例：交通汽修/停車 → 交通汽修／停車） */
function toFirebaseKey(s) {
  const map = { '.': '．', '#': '＃', '$': '＄', '[': '［', ']': '］', '/': '／' };
  return String(s).replace(/[.#$\[\]\/]/g, (c) => map[c]);
}
