/**
 * 補舊帳的店名和分類（v21，2026/12/25 Charlie 同意補 12 月玉山 8 筆）。
 * 只補「刷卡通知記的、店名空著、分類還是其他、不是自己選過分類」的筆；時間、金額、卡要完全相同，而且剛好一筆。
 * 不改金額、不新增、不刪除。任何一筆對不上就整批不寫。
 * 寫入前先把整本 txns 複製到 /users/{uid}/backups/{stamp}/txns，並記下改了哪幾筆（changes），restore 用它還原。
 */

/**
 * @param {{date, amount, card, merchant, merchantRaw?, category}[]} rows
 * @param {Object[]} txns  這段期間的交易（要有 id）
 * @return {{ok: boolean, rows: Object[]}}  每列 { date, amount, merchant, category, id|null }
 */
function planBackfill(rows, txns) {
  const used = {};
  const out = (Array.isArray(rows) ? rows : []).map((r) => {
    const hits = CATEGORY_LIST.indexOf(r.category) < 0 || !cleanText_(r.merchant, 100) ? [] : (txns || []).filter((t) => !used[t.id]
      && t.source === 'push' && !t.merchant && canReclassify(t) && String(t.card) === String(r.card)
      && String(t.date) === String(r.date) && Number(t.amount) === r.amount);
    const id = hits.length === 1 ? hits[0].id : null;
    if (id) used[id] = true;
    return { date: r.date, amount: r.amount, merchant: cleanText_(r.merchant, 100), merchantRaw: cleanText_(r.merchantRaw || r.merchant, 100), category: r.category, id };
  });
  return { ok: out.length > 0 && out.every((r) => r.id), rows: out };
}

/** 網頁應用程式 action: 'backfill'（要 token）。{ rows, dryRun } 或 { restore: stamp }；沒寫 dryRun: false 就只試跑。 */
function handleBackfill_(body) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25 * 1000)) return jsonReply_({ ok: false, message: '系統忙碌，請稍後再試' });
  try {
    const { uid } = getSettings_();
    const base = `users/${uid}`;
    const dryRun = body.dryRun !== false;
    if (body.restore) {
      const stamp = String(body.restore);
      if (!/^\d{8}T\d{4}$/.test(stamp)) return jsonReply_({ ok: false, message: '備份名稱不對' });
      const changes = fbGet_(`${base}/backups/${stamp}/changes`);
      if (!changes) return jsonReply_({ ok: false, message: '找不到這份備份' });
      const undo = {};
      Object.keys(changes).forEach((id) => {
        if (!fbExists_(`${base}/txns/${id}`)) return; // 之後刪掉的不救回來
        ['merchant', 'merchantRaw', 'category'].forEach((k) => { undo[`txns/${id}/${k}`] = changes[id][k]; });
      });
      if (!dryRun && Object.keys(undo).length) fbPatch_(base, undo);
      return jsonReply_({ ok: true, dryRun, restored: Object.keys(undo).length / 3 });
    }
    const dates = (Array.isArray(body.rows) ? body.rows : []).map((r) => String(r.date)).sort();
    if (!dates.length) return jsonReply_({ ok: false, message: '沒有任何一筆' });
    const plan = planBackfill(body.rows, fbTxnsBetween_(uid, dates[0], dates[dates.length - 1]));
    if (!plan.ok) return jsonReply_({ ok: false, message: '有對不上的，整批都沒寫', rows: plan.rows });
    if (dryRun) return jsonReply_({ ok: true, dryRun: true, rows: plan.rows });

    const all = fbGet_(`${base}/txns`);
    const stamp = taipeiNow_().replace(/[-:]/g, '');
    if (fbExists_(`${base}/backups/${stamp}`)) return jsonReply_({ ok: false, message: '這一分鐘已經有備份，請等一分鐘再試' });
    const changes = {};
    const updates = {};
    plan.rows.forEach((r) => {
      const t = all[r.id];
      changes[r.id] = { merchant: t.merchant || '', merchantRaw: t.merchantRaw || '', category: t.category };
      ['merchant', 'merchantRaw', 'category'].forEach((k) => { updates[`txns/${r.id}/${k}`] = r[k]; });
    });
    fbPut_(`${base}/backups/${stamp}`, { txns: all, changes });
    const saved = Object.keys(fbGet_(`${base}/backups/${stamp}/txns`) || {}).length;
    if (saved !== Object.keys(all).length) return jsonReply_({ ok: false, message: '備份筆數不對，沒有寫入' });
    fbPatch_(base, updates);
    console.log(JSON.stringify({ event: 'backfill_saved', backup: stamp, rows: plan.rows.length }));
    return jsonReply_({ ok: true, backup: stamp, backedUp: saved, rows: plan.rows });
  } catch (err) {
    console.error(JSON.stringify({ event: 'backfill_error', reason: String((err && err.message) || err).slice(0, 300) }));
    return jsonReply_({ ok: false, message: String((err && err.message) || err).slice(0, 200) });
  } finally {
    lock.releaseLock();
  }
}
