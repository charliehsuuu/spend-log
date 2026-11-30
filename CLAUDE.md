# 刷卡記帳 App — 工作規則

完整規格見 `SPEC.md`。

- 介面文字一律繁體中文（台灣用語）；程式碼、變數名用英文。
- 動任何檔案前先列計畫，等 Charlie 確認再執行。
- 刪除、覆寫、改名檔案前一律先問。
- 一次只做一個階段；每個階段結束要列出「我該怎麼驗收」的步驟，Charlie 不是工程師，步驟要具體到點哪裡、看到什麼。
- 不確定的地方明說，不要猜；看不清或待確認的欄位標【待補】。
- 金鑰、密鑰、uid 不可寫死在前端或提交到 GitHub（用 `.env` / Script Properties，`.gitignore` 要擋）。
  - 例外：Firebase Web 設定（`firebaseConfig` 的 apiKey、projectId 等）是公開識別碼，放在 `index.html`（2026/11/30 Charlie 同意）。保護靠 Security Rules、授權網域、API key 參照網址限制。
- Firebase Security Rules 是唯一的資料防線；前端白名單判斷不算保護。
- 部署：GitHub Pages，repo `charliehsuuu/spend-log`，使用已登入的 `gh` CLI。
