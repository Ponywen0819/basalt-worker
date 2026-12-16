# 下一版規格變更（plugin 0.4.0）

這份文件記錄接下來要做的修改。`SPEC.md` 與 `spec/` 描述目前的實作，在對應版本實作完成並合併之前不動它們。合併時，把對應版本的「規格修改」寫進 `SPEC.md` 與 `spec/`，再刪除已合併的章節（全部合併後刪除本文件）。

基準：目前的 `SPEC.md` 與 `spec/`、plugin 0.3.1。

---

# plugin 0.4.0（經濟帳架構升級：`--verify` 與單線佇列）

> 前提：basalt 伺服器維持嚴格 `concurrency = 1`（硬體壓力零增加），靠減少 Claude 主對話往返輪次把多任務經濟帳翻正。

## 1. `start --verify CMD`：由 runner 獨立執行驗收（同步解決 `spec/dispatch.md` §9 #1）

**原因**

- 目前每題結束後，Claude 必須再花一輪執行 `cd <worktree> && <測試指令>`，不但多一輪長對話重算，還會因 worktree 不在主專案目錄而觸發 Claude Code 權限提示（`spec/dispatch.md` §9 #1）。

**實作修改**

- `claude-plugin/bin/basalt-dispatch`、`claude-plugin/lib/gatectl.py`：
  - `start` 新增選用參數 `--verify "<cmd>"`（由派工的 Claude 指定，不來自 opencode）。
  - `cmd_runner` 在 `opencode` 正常結束（exit 0）後，自動於 worktree 內以獨立子進程執行 `--verify` 指令（套用同樣的 `child_env`，加上逾時上限），將 exit code 與精簡輸出尾段寫入 `meta.json` 與 `verify.log`，並直接呈現於 `summary()`。
  - 若 `--verify` 失敗，`summary()` 明確標示 `verify: FAILED (exit N)` 與輸出尾段，避免 Claude 誤判通過（任務仍保留 worktree 供審查或修正）。
  - 另提供 `basalt-dispatch check TASK -- CMD` 作為手動補跑驗收指令的入口（走 `allowed-tools: Bash(basalt-dispatch *)`，不再跳 worktree 目錄外權限提示）。

**測試**

- `claude-plugin/tests/dispatch-test.sh` 新增 **T38**：
  - `start --verify "python3 -m unittest …"` 通過與失敗兩種情境，`summary()` 正確顯示獨立驗證結果；`basalt-dispatch check TASK -- …` 可在 worktree 內執行並回傳對應結束碼。

**規格修改（合併時）**

- `spec/dispatch.md` §2、§3.2、§3.5：補列 `--verify` 與 `check` 指令。
- `spec/dispatch.md` §6：驗收條件加入 T38。
- `spec/dispatch.md` §9：刪除第 1 項（worktree 跑測試跳權限提示）。

---

## 2. 單線排隊佇列與批次等待（`max_concurrency = 1`）

**原因**

- 目前 `cmd_reserve` 遇到已有任務在跑就回傳 5，導致 `ledgerline` 任務 1–5 這類獨立模組必須逐題「派工 → 等待 → 審查 → 套用」，主對話重算 25–30 輪，並容易跨過 Prompt Cache TTL。
- 伺服器端只能承載 `concurrency = 1`，但「大腦批次派工」與「本地單線依序執行」可以解耦：一輪派完 N 題、本地嚴格單線依序消化、整批結束才叫醒 Claude。

**實作修改**

- `claude-plugin/bin/basalt-dispatch`、`claude-plugin/lib/gatectl.py`：
  - `start` 新增 `--queue`（與選用 `--batch ID`）：當已有任務在執行時，不回傳 5，而是先依派工當下的主 checkout 建立獨立 worktree 與任務目錄，將任務標記為 `queued` 並排入 `$STATE_DIR/queue.json`（保留預設不帶 `--queue` 時回傳 5 的既有行為，維持相容）。
  - **嚴格單線執行**：佇列採 FIFO，**當前任務必須完全結束（含 `--verify`）並釋放鎖後**，runner 才接續啟動下一個 `queued` 任務。若當前任務處於 `waiting-approval`（等 Claude／使用者決定），佇列不提前啟動下一題，確保任何時刻最多只有 1 個 `opencode` 實例呼叫伺服器（硬體壓力 `+0`）。
  - 新增 `basalt-dispatch wait --batch BATCH_ID`（或 `wait TASK1 TASK2 …`）：等到整批全部結束，或任一任務出現 `needs-claude` 時回傳（exit 3 標明哪個 TASK 的哪個 SEQ）；若批次中單題失敗或逾時，**預設繼續跑完佇列剩餘獨立任務**，最後一次彙整每題狀態、`verify` 結果與 `diff --stat` 回報。
  - **Hook 同步**：`Stop` hook 與 `SessionStart` 需將 `queued` 狀態視為進行中任務（沒掛 `wait` 擋下、跨 session 列出剩餘佇列）；`cancel TASK` 支援直接取消尚未啟動的 `queued` 任務。
  - 套用階段直接沿用既有的三路合併 `merge_files()` 逐題 `apply` 回主 checkout（同批任務應分工於不同模組／檔案以減少合併衝突）。

**測試**

- `claude-plugin/tests/dispatch-test.sh` 新增 **T39**：
  - 連續 `start --queue --batch b1` 派入 3 個獨立任務，確認任意時刻最多只有 1 個 opencode 執行（`concurrency = 1`）；
  - 其中第 2 題失敗時，第 3 題仍完成，`wait --batch b1` 結束時一次回報 3 題摘要；
  - 其中 1 題觸發 `needs-claude` 時，`wait --batch b1` 以 exit 3 叫醒並指出對應 TASK 與 SEQ；
  - `cancel` 可取消尚在 `queued` 的任務。

**規格修改（合併時）**

- `spec/dispatch.md` §2、§3.1、§3.2、§3.3、§3.6、§7：補列 `--queue`、`--batch`、`wait --batch` 與 `queued` 狀態；更新 §7「一次一個任務」改為「伺服器端一次執行一個任務，支援本地排隊批次派工」。
- `spec/dispatch.md` §6：驗收條件加入 T39。
- `docs/operations.md` §1、§7：更新版本為 0.4.0、驗收條件涵蓋 T1–T39。
