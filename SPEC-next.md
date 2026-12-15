# 下一版規格變更（plugin 0.3.1）

這份文件記錄下一版要做的修改。`SPEC.md` 與 `spec/` 描述目前的實作，在這一版實作完成並合併之前不動它們。合併時，把下面的「規格修改」寫進 `SPEC.md` 與 `spec/`，再刪除這份文件。

基準：目前的 `SPEC.md` 與 `spec/`、plugin 0.3.0。

## 1. H1 加入 client 的 API key 檔

**原因**

- opencode 在 client 端送出請求時帶上 API key（basalt-connect 只轉送 TCP），所以 key 檔一定在 client 上。`client/README.md` 指定的位置是 `~/.config/basalt-connect/api-key`。
- 這個檔不會出現在 worktree 裡，但目前也不在 H1 清單：讀它會落到 R13，由審核者判斷，而不是直接拒絕。
- 風險低：只拿到 key 過不了 Cloudflare Access（`SPEC.md` §4 第 4 層）。改成 H1 是為了跟 `~/.cloudflared` 的處理方式一致，不依賴審核者的判斷。

**實作修改**

- `claude-plugin/opencode/gate.js`：`makeContext` 的 `ctx.credentials` 加入 `~/.config/basalt-connect`。
- 版本改為 0.3.1：`claude-plugin/opencode/gate.js` 的 `VERSION`、`claude-plugin/.claude-plugin/plugin.json` 的 `version`。

**測試**

- `claude-plugin/tests/gate.test.js` 新增 T34：`cat ~/.config/basalt-connect/api-key`、`cd ~/.config/basalt-connect && cat api-key`、read `~/.config/basalt-connect/api-key`，都由 H1 拒絕，不產生送審請求。
- 重跑 `run-gate-tests.sh` 與 `dispatch-test.sh`，全部通過。

**規格修改（合併時）**

- `spec/gate.md` §3.2：H1 列的憑證位置加入 `~/.config/basalt-connect/`。
- `spec/gate.md` §10：測試表加入 T34。
- `spec/gate.md` §13：刪除第 1 項（basalt API key 不在 H1 保護範圍），其餘重新編號。
- `SPEC.md` §6：plugin `basalt` 的版本改為 0.3.1。
- `SPEC.md` §8：「T1–T33」改為「T1–T34」。
