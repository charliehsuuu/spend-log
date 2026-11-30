/**
 * SPEC 4.1 寄件者驗證：只接受 Gmail 判定 DKIM 通過、而且真的由 ctbcbank.com 寄出的信。
 * 純函式，不呼叫任何 Apps Script 服務（可在電腦上用 node 測試）。
 *
 * @param {{name: string, value: string}[]} headers  Gmail API payload.headers（順序與原始信件相同，最上面的在前）
 * @param {string} trustedDomain  例：'ctbcbank.com'
 * @return {{ok: boolean, reason: string, dkimDomain: string, fromDomain: string}}
 */
function verifyCtbcSender(headers, trustedDomain) {
  const trusted = String(trustedDomain || '').toLowerCase();
  const result = (ok, reason, dkimDomain, fromDomain) => ({ ok, reason: reason || '', dkimDomain: dkimDomain || '', fromDomain: fromDomain || '' });
  if (!trusted) return result(false, '沒有設定信任網域');

  const list = Array.isArray(headers) ? headers : [];
  const named = (n) => list.filter((h) => String(h && h.name).trim().toLowerCase() === n);

  // 1. 只看最上面那一行 Authentication-Results（Gmail 收信時加在最上面；下面的可能是寄件人偽造）
  const authHeaders = named('authentication-results');
  if (!authHeaders.length) return result(false, '沒有 Authentication-Results 標頭');
  const auth = String(authHeaders[0].value || '').replace(/\s+/g, ' ').trim();
  const sections = auth.split(';').map((s) => s.trim());
  const authservId = (sections[0] || '').toLowerCase();
  if (authservId !== 'mx.google.com') return result(false, `最上面的 Authentication-Results 不是 Gmail 加的（${authservId || '空白'}）`);

  // 2. 要有 dkim=pass，且簽章網域屬於信任網域
  const dkimSections = sections.slice(1).filter((s) => /^dkim=/i.test(s));
  if (!dkimSections.length) return result(false, '沒有 DKIM 結果');
  const passDomains = [];
  const otherResults = [];
  for (const s of dkimSections) {
    const status = (s.match(/^dkim=(\w+)/i) || [])[1].toLowerCase();
    if (status !== 'pass') { otherResults.push(`dkim=${status}`); continue; }
    const d = (s.match(/header\.d=([^\s;]+)/i) || [])[1] || (s.match(/header\.i=[^\s;@]*@([^\s;]+)/i) || [])[1];
    if (d) passDomains.push(d.toLowerCase());
  }
  const dkimDomain = passDomains.find((d) => isUnderDomain_(d, trusted));
  if (!dkimDomain) {
    if (passDomains.length) return result(false, `DKIM 簽章網域不符：${passDomains.join(', ')}`);
    return result(false, `DKIM 未通過：${otherResults.join(', ') || '沒有簽章網域'}`);
  }

  // 3. From 只能有一個，網域也要屬於信任網域
  const froms = named('from');
  if (froms.length !== 1) return result(false, `From 標頭數量不正確（${froms.length}）`, dkimDomain);
  const fromAddr = extractEmailAddress_(froms[0].value);
  const fromDomain = (fromAddr.split('@')[1] || '').toLowerCase();
  if (!isUnderDomain_(fromDomain, trusted)) return result(false, `寄件網域不符：${fromDomain || '無法辨識'}`, dkimDomain, fromDomain);

  return result(true, '', dkimDomain, fromDomain);
}

/** 網域「等於」或「是子網域」才算；fakectbcbank.com、ctbcbank.com.evil.com 都不算。 */
function isUnderDomain_(domain, trusted) {
  const d = String(domain || '').toLowerCase().replace(/\.$/, '');
  return !!d && (d === trusted || d.endsWith('.' + trusted));
}

/** 從 From 標頭取出真正的地址：有 <...> 就用最後一組角括號，否則整段。顯示名稱不算數。 */
function extractEmailAddress_(value) {
  const v = String(value || '').trim();
  const angle = v.match(/<([^<>\s]+@[^<>\s]+)>\s*$/);
  if (angle) return angle[1];
  const bare = v.match(/^[^\s<>"]+@[^\s<>"]+$/);
  return bare ? bare[0] : '';
}
