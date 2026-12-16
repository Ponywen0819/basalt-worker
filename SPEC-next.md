# 下一版規格變更（plugin 0.3.1 → 0.4.0）

這份文件記錄接下來要做的修改。`SPEC.md` 與 `spec/` 描述目前的實作，在對應版本實作完成並合併之前不動它們。合併時，把對應版本的「規格修改」寫進 `SPEC.md` 與 `spec/`，再刪除已合併的章節（全部合併後刪除本文件）。

基準：目前的 `SPEC.md` 與 `spec/`、plugin 0.3.0。

> 建議分兩版推進：**0.3.1** 只動閘門規則、輸出長度與 skill 指引（不動任務狀態機，低風險可先合併）；**0.4.0** 再動 runner 的 `--verify` 與單線排隊佇列（翻正多任務經濟帳）。

---

# plugin 0.3.1（閘門精準化與主對話減肥）

## 1. H1 加入 client API key 檔與 `opencode.json` `{file:…}` 路徑

**原因**

- opencode 在 client 端送出請求時帶上 API key（basalt-connect 只轉送 TCP），所以 key 檔一定在 client 上。`client/README.md` 指定的位置是 `~/.config/basalt-connect/api-key`。
- 本機或自訂環境下，`opencode.json` 裡的 `{file:…}` 也可能指向其他路徑（例如本機指向 `{file:<basalt-worker>/secrets/basalt-api-key}`，在其他專案派工時不在 `ctx.main/secrets` 內）。
- 這些檔案不會出現在 worktree 裡，但目前不在 H1 清單：讀它會落到 R13，由審核者判斷，而不是直接拒絕。改成 H1 是為了跟 `~/.cloudflared` 的處理方式一致，不依賴審核者的判斷。
- **R11 刻意不加 `basalt-connect`**：避免在 `basalt-worker` 自己的 repo 派工時，`grep basalt-connect` 這類正常搜尋不斷誤觸 R11。

**實作修改**

- `claude-plugin/opencode/gate.js`：
  - `makeContext` 的 `ctx.credentials` 加入 `~/.config/basalt-connect`。
  - 啟動時若存在 `gate/extra-credentials.json`（陣列，含絕對路徑），將其併入 `ctx.credentials`。
  - 版本改為 0.3.1（`VERSION`）。
- `claude-plugin/lib/gatectl.py`：
  - `cmd_launch` 準備 `opencode-config` 時，掃描 `opencode.json` 中的 `{file:…}` 參照，展開 `~`／`$HOME` 並轉成絕對路徑後寫入 `gate/extra-credentials.json`（找不到或解析失敗時寫空陣列，不阻斷啟動）。
- `claude-plugin/.claude-plugin/plugin.json`：`version` 改為 `0.3.1`。

**測試**

- `claude-plugin/tests/gate.test.js` 新增 **T34**：
  - `cat ~/.config/basalt-connect/api-key`、`cat $HOME/.config/basalt-connect/api-key`、`cd ~/.config/basalt-connect && cat api-key`、read `~/.config/basalt-connect/api-key`，以及 `extra-credentials.json` 指定的自訂 `{file:…}` 路徑，都由 H1 拒絕，不產生送審請求。
- 重跑 `run-gate-tests.sh` 與 `dispatch-test.sh`，全部通過。

**規格修改（合併時）**

- `spec/gate.md` §2：任務的 `gate/` 目錄補列 `extra-credentials.json`（由 launch 從 `opencode.json` 的 `{file:…}` 萃取）。
- `spec/gate.md` §3.1：H1 列的憑證位置加入 `~/.config/basalt-connect/` 與 `opencode.json` `{file:…}` 指向的檔案。
- `spec/gate.md` §6：驗收條件加入 T34。
- `spec/gate.md` §9：刪除第 1 項（basalt API key 不在 H1 保護範圍），其餘重新編號。

---

## 2. `gate.js` 補齊 worktree 內無害指令白名單（減少 R13 誤送審）

**原因**

- 試用紀錄前 7 個任務共 17 次送審，全數為 worktree 內安全操作、審核者 100% 放行。`parseShell()` 已會拆段，誤落 R13 的主因是白名單漏列四類常見無害用法：`sort` 等純過濾器、`python3 --version`、執行 worktree 內套件的 `python3 -m <pkg>`，以及 worktree 內的 `chmod`。
- **刻意不動 R8**：在無 OS sandbox 下，`python3 -c` 與 `heredoc` 可執行任意程式碼（讀取憑證或連線），維持走審核者（Haiku）做語意檢查。

**實作修改**

- `claude-plugin/opencode/gate.js`：
  - `READ_CMDS` 加入純唯讀文字過濾器：`sort`、`uniq`、`cut`、`tr`、`basename`、`dirname`。
  - `python`／`python3` 分支：
    - 放行僅查版本的 `python3 --version`、`python3 -V`（不帶其他執行參數）。
    - 放行 `python3 -m <mod>` 當 `<mod>` 為合法模組識別字（`^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$`），且其頂層名稱在目前 `cwd` 下對應到 worktree 內（`inScope`）實際存在的 `<top>.py` 或 `<top>/__init__.py`（與現行放行 `python3 <worktree內腳本>` 同一安全等級）。
  - `chmod` 分支：當所有 `targets` 非空且全在 `inScope` 時設 `ok = true`（`chown`、`chgrp` 與 scope 外的 `chmod` 維持原規則）。

**測試**

- `claude-plugin/tests/gate.test.js` 新增 **T35**：
  - `find . -type f | sort | uniq`、`python3 --version`、`python3 -m <worktree內套件>`、worktree 內 `chmod +x .githooks/pre-commit` → P2 放行。
  - `python3 -m http.server`（非 worktree 模組）、`python3 -c "print(1)"`、`chmod +x /tmp/x` → 仍分別落入 R13、R8、R6，不放行。

**規格修改（合併時）**

- `spec/gate.md` §3.1 shell 白名單表：讀取與搜尋補 `sort`、`uniq`、`cut`、`tr`、`basename`、`dirname`；檔案操作補範圍內的 `chmod`；建置與測試補 `python --version`/`-V` 與 `python -m <範圍內模組>`。
- `spec/gate.md` §6：驗收條件加入 T35。

---

## 3. 細分 R5 讀寫權限（`git` 唯讀與預演不觸發必升級）

**原因**

- 任務 8 的 7 次送審有 5 次是 R5，其中 4 次只是唯讀或預演（`git config --get`、`git clean -n`、`git clean -nd`），卻因為 R5 只看子指令名稱而被強制升級給 Claude，每次多等 6–9 秒。

**實作修改**

- `claude-plugin/opencode/gate.js`（`git` 分支）：
  - `git config`：若帶 `--get`、`--get-all`、`--get-regexp`、`--list` 或 `-l`，且不帶任何寫入旗標（`--unset`、`--unset-all`、`--add`、`--replace-all`、`--rename-section`、`--remove-section`、`-e`/`--edit`、`--set`、`--set-all`）也不帶指向 scope 外的 `-f`/`--file`，不觸發 R5，改設 `ok = true`（若 `--file` 指向憑證仍先受 H1 拒絕）。
  - `git clean`：若帶 `-n` 或 `--dry-run`（含短參數合併如 `-nd`），且**絕不含** `-f` 或 `--force`（含合併短參數如 `-nf`），不觸發 R5，改設 `ok = true`。
  - 其他會改狀態的 `git config`、`git clean -f`、`push`、`remote`、`worktree`、`switch`、`reset --hard`、切換分支的 `checkout` 維持 R5（必升級）。

**測試**

- `claude-plugin/tests/gate.test.js` 新增 **T36**：
  - `git config --get core.hooksPath`、`git config --list`、`git clean -n`、`git clean -nd` → P2 放行。
  - `git config core.hooksPath .githooks`、`git config --unset user.name`、`git clean -fd`、`git clean -n -f`、`git clean -nf` → 仍觸發 R5。

**規格修改（合併時）**

- `spec/gate.md` §3.1：R5 說明改為「改 git 共用狀態（唯讀的 `config --get/--list` 與預演的 `clean -n/--dry-run` 除外）」；shell 白名單 git 列補上該兩項。
- `spec/gate.md` §6：驗收條件加入 T36。

---

## 4. 同任務「原子指令核准快取」（消除重複升級）

**原因**

- 任務 8 中使用者核准 `git config core.hooksPath .githooks` 後，opencode 為補 `chmod +x` 把同一個 `git config` 拼在同一行重送（`chmod +x …; git config core.hooksPath .githooks`），因為單次核准不留快取且 `uMatch` 只比對整行，導致同一操作再次升級。

**實作修改**

- `claude-plugin/opencode/gate.js`：
  - 產生 `shell` 送審請求（`pending/<SEQ>.json`）時，一併寫入 `gate.js` 自己解析好的正規化段落清單 `segments`（每段含 `{cwd, words, redirs}`；若整行含 R8 動態結構則不產生可快取段落，避免 JS／Python 維護兩套 parser）。
  - `analyseShell` 逐段檢查時，先走 H1／H2（硬性禁止永遠不可被快取覆蓋）；若該段的 `(cwd, words, redirs)` 精確命中 `gate/approved-segments.json` 且不觸發 H1／H2，該段視為已核准（`ok = true`，不重複觸發該段的 R 規則）。
- `claude-plugin/lib/gatectl.py`（`cmd_approve`）：
  - 以 `claude` 或 `user` 放行 `shell` 請求時，將該請求的 `segments` 附加寫入 `gate/approved-segments.json`（僅在該任務有效，不跨任務；純精確比對，不含萬用字元）。

**測試**

- `claude-plugin/tests/gate.test.js` 與 `dispatch-test.sh` 新增 **T37**：
  - 任務內核准 `git config core.hooksPath .githooks` 後，在同一 `cwd` 再執行 `chmod +x .githooks/pre-commit && git config core.hooksPath .githooks` → 不再觸發 R5，直接放行；
  - 換到不同 `cwd` 或換另一個任務執行相同指令 → 仍觸發 R5；
  - 快取不可繞過 H1／H2，也不快取 R8 動態指令。

**規格修改（合併時）**

- `spec/gate.md` §2：`gate/` 目錄補列 `approved-segments.json`；送審請求欄位補列 `segments`（僅 `shell`）。
- `spec/gate.md` §3.2：說明同一任務內已核准的原子 shell 段落不再重複升級（僅限同 `cwd` 精確比對，不跨任務，不覆蓋 H 規則與 R8）。
- `spec/gate.md` §6：驗收條件加入 T37。

---

## 5. 收斂 `summary()` 輸出與更新 `delegate` skill 指引

**原因**

- 實驗 2 顯示委派後主對話脈絡暴增 ~2 萬 token（含 6,000 字元 `opencode.out` 與整份 944 行 diff），導致後續每輪重算抵消掉省下的 output token。
- 實驗 1 三個審查瑕疵均屬於「合約沒明講的隱含邊界」，但模型對「提示裡有列出的情境」執行度接近 100%。
- 實驗 2、3 顯示單題、規格與測試量接近或超過實作量的任務，委派在經濟上不划算。

**實作修改**

- `claude-plugin/lib/gatectl.py`：
  - `summary()` 裡 `opencode.out` 預設截取最後 **1,200 字元**（原 6,000 字元），完整輸出保留在 `basalt-dispatch log TASK`。
- `claude-plugin/skills/delegate/SKILL.md`：
  - **What to delegate**：補上經濟門檻——單檔小改或「寫規格＋審查的成本 ≥ 實作量」直接自己做；優先委派給 1 份規格對多模組、已有大測試套件、大量樣板／移植，以及「唯讀偵察（先掃大專案或長 log 產出精簡摘要給 Claude）」。
  - **The loop §1（寫 prompt）**：固定加入精簡的通用邊界自檢提示（極端數值／`-0.00`、互斥或半套設定、非預期路徑／目錄／格式錯誤的例外攔截）。
  - **The loop §6（Review）**：補上脈絡隔離原則——diff 超過約 150 行時，優先派一個乾淨上下文的 Reviewer Subagent 讀 `basalt-dispatch diff TASK` 對照合約審查，只把結論與缺陷清單回報給主對話，避免主對話膨脹。

**規格修改（合併時）**

- `spec/dispatch.md` §3.5：同步更新 delegate skill 的委派門檻、邊界自檢提示與大 diff 子代理審查步驟。
- `docs/operations.md` §1：plugin `basalt` 版本改為 0.3.1；§7：「T1–T33」改為「T1–T37」。

---

# plugin 0.4.0（經濟帳架構升級：`--verify` 與單線佇列）

> 前提：basalt 伺服器維持嚴格 `concurrency = 1`（硬體壓力零增加），靠減少 Claude 主對話往返輪次把多任務經濟帳翻正。

## 6. `start --verify CMD`：由 runner 獨立執行驗收（同步解決 `spec/dispatch.md` §9 #1）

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

## 7. 單線排隊佇列與批次等待（`max_concurrency = 1`）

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
