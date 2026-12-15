# 派工（opencode dispatch）

總覽與其他部分見 [SPEC.md](../SPEC.md)。

## 1. 範圍與流程

Claude Code 用 plugin `basalt`（`claude-plugin/`）把範圍明確的工作交給 opencode。這份規格涵蓋派工的部分：建立任務 worktree、啟動與監看 opencode、在有事時叫醒 Claude、審查後套回或丟棄，以及讓 Claude 照這個流程做的 skill 與 hooks。opencode 執行期間每個操作的分類、審核與升級見 [gate.md](gate.md)。

```
Claude（delegate skill）
  │ basalt-dispatch start ──► 建 worktree、任務目錄 ──► 背景 runner 啟動 opencode（載入 gate plugin）
  │ basalt-dispatch wait（背景執行）
  │      ├─ 有升級請求：結束碼 3 ──► Claude 決定（approve / deny / ask）──► 再掛 wait
  │      └─ 任務結束：結束碼 0 或 1
  ▼
Claude 審查：diff、自己跑測試 ──► apply（套回主 checkout，不 commit）或 discard
```

opencode 在獨立的 git worktree、在背景工作。Claude 只在任務結束或有升級請求時被叫醒，不輪詢。

## 2. 元件

| 元件 | 檔案 | 執行位置 | 職責 |
|---|---|---|---|
| basalt-dispatch | `bin/basalt-dispatch`（bash）、`lib/gatectl.py`（Python 3.8 以上，只用標準函式庫） | Claude Code 的 Bash 工具；背景 runner | 建 worktree 與任務目錄、啟動與監看 opencode、呼叫審核者、交換請求與決定、apply 與 discard |
| delegate skill | `skills/delegate/SKILL.md` | Claude Code | 告訴 Claude 什麼適合派、怎麼寫 prompt、怎麼處理升級、怎麼審查與收尾（§10） |
| status skill | `skills/status/SKILL.md` | Claude Code（只能使用者叫用：`/basalt:status`） | 執行 `basalt-dispatch status`：連線、登入期限、伺服器狀態、執行中的任務 |
| SessionStart hook | `hooks/session-start.sh` | Claude Code | 讓轉送在背景跑起來，告訴 Claude 能不能派工，提醒留下的任務（§11） |
| Stop hook | `hooks/hooks.json` → `gatectl.py stop-hook` | Claude Code | Claude 結束回合前，檢查有沒有任務沒人在等，或有升級請求沒處理（§11） |

gate plugin（`opencode/gate.js`）與審核者（`reviewer/prompt.md`）見 [gate.md](gate.md)。plugin 不含任何憑證，也不改使用者的 opencode 設定。

## 3. 名詞

| 名詞 | 定義 |
|---|---|
| 任務（task） | 一次 `basalt-dispatch start`，對應一個 worktree、一個 opencode 程序、一個任務目錄 |
| 任務 ID | `<repo 名稱>-<YYYYMMDD-HHMMSS>-<pid>`（`--in-place` 時用目前目錄名稱），與 worktree 目錄名稱相同 |
| `$STATE_DIR` | `BASALT_STATE_DIR`，預設 `~/.cache/basalt-dispatch` |
| worktree | 任務的 git worktree `$STATE_DIR/worktrees/<id>/`，內容是主 checkout 當下的快照；`--in-place` 時就是目前目錄 |
| 主 checkout | worktree 所屬 repo 的主要工作目錄，`apply` 的目的地 |
| 監督者 | 執行 `start` 的 Claude Code 主程式，以 PID 加啟動時間識別（§8） |

送審請求、升級、決定者等名詞見 [gate.md §2](gate.md#2-名詞)。

## 4. 指令

| 指令 | 行為 | 結束碼 |
|---|---|---|
| `start [--title T] [--timeout SEC] [--from-head] [--in-place] [--no-reviewer] [PROMPT…]` | prompt 取自參數，沒有參數就讀 stdin。依 §5 啟動任務，印出任務 ID、worktree 與下一步 | 0 已啟動；1 前提不符或失敗（印出原因）；5 已有任務在跑（印出它的 ID） |
| `wait TASK` | 有 `needs-claude` 的請求就依 SEQ 印出每一個（規則、指令或路徑、審核者的理由、edit 的 diff）後回傳；否則一直等到出現這種請求或任務結束，沒有時間上限。審核中與 `needs-user` 的請求不會讓它回傳。等待期間把自己的 PID 與啟動時間寫進 `gate/waiter`。發現 runner 已死時把任務標成 `failed` | 0 完成；1 失敗、逾時或取消；3 有 `needs-claude` 的請求 |
| `pending TASK` | 列出未決的送審請求與狀態 | 0 |
| `approve TASK SEQ --note MSG [--by user] [--pattern GLOB]` | 寫入放行決定（[gate.md §5](gate.md#5-送審請求的處理)）；`--note` 必填 | 0；1 請求不存在、狀態不是 `needs-claude` 或 `needs-user`，或 `--pattern` 不合規定 |
| `deny TASK SEQ [--by user] [--note MSG] MESSAGE` | 寫入拒絕決定；`MESSAGE` 必填，原文傳給模型 | 同 `approve` |
| `ask TASK SEQ --note MSG` | 把 `needs-claude` 的請求改成 `needs-user`，表示 Claude 已在對話裡問使用者 | 0；1 請求不存在或狀態不對 |
| `cancel TASK` | 寫 `cancel` 檔讓 runner 結束 opencode（最多等 20 秒，之後直接送 SIGTERM），狀態 `cancelled`，釋放鎖；worktree 保留 | 0 |
| `log TASK` | 稽核紀錄依（規則、結果、決定者）的統計、每個送審請求與審核者的理由、審核者錯誤、opencode 最後 40 行輸出 | 0 |
| `tools [--since Nd]` | 各任務稽核紀錄裡被 H4 擋下的工具名稱與次數，預設 7 天 | 0 |
| `diff TASK\|WORKTREE` | 變更的檔案、diff stat 與完整 diff（含新檔） | 0 |
| `apply TASK\|WORKTREE` | 依 §7 套回主 checkout，刪除 worktree | 0；1 無法乾淨合併（什麼都不改，worktree 與 patch 保留） |
| `discard TASK\|WORKTREE` | 刪除 worktree 與它的改動 | 0 |
| `list` | 目前 repo 的 task worktree | 0 |
| `status` | `basalt-connect status`、未結束的任務（狀態、監督者是否在線、有沒有 waiter、各狀態的請求數）、目前 repo 的 task worktree | 0 |
| `run …` | 已移除，印出改用 `start` 加 `wait` 的提示 | 2 |

`diff`、`apply`、`discard` 的參數可以是任務 ID 或 worktree 路徑；以任務 ID 呼叫時，不論目前在哪個目錄，都以 worktree 所屬的 repo 為準。參數必須是那個 repo 的 linked worktree，主 checkout 本身一律拒絕。

環境變數：`BASALT_MODEL`（預設 `basalt/Qwen4-35B-A3B`）、`OPENCODE_BIN`（否則找 PATH、`~/.opencode/bin`、`~/.local/bin`）、`BASALT_DISPATCH_TIMEOUT`（預設 1800）、`BASALT_CLAUDE_BIN`（否則找 PATH、`~/.local/bin/claude`、`~/.claude/local/claude`）、`BASALT_STATE_DIR`、`BASALT_GATE_CONFIG`（[gate.md §9](gate.md#9-閘門設定檔)）。

## 5. 啟動流程（`start`）

1. **前提檢查**，任一項不符就不啟動，結束碼 1：
   - `opencode --version` 的主版本是 2；
   - 找得到監督者（§8）；
   - 閘門設定檔格式正確，不存在就用預設（[gate.md §9](gate.md#9-閘門設定檔)）；
   - 沒有 `--no-reviewer` 時，找得到 `claude` CLI，且 `claude auth status` 回報已登入。
2. 不是 `--in-place` 時，必須在 git repo 裡；切到主 checkout 的根目錄。`--from-head` 而主 checkout 有未 commit 的改動時，印出提示。
3. 執行 `basalt-connect ensure`，失敗就停。
4. 取得一次一個任務的鎖：`$STATE_DIR/lock/`，裡面的 `owner.json` 記任務 ID 與持有者 PID。持有者已不在就清掉重取；還在就印出它的任務 ID，結束碼 5。取鎖時順便清理舊任務（§9）。
5. 建 worktree（不是 `--in-place` 時）：
   - 預設從主 checkout 目前的內容開始：有未 commit 的改動或未追蹤的檔案時，用暫時 index 把工作目錄（含未追蹤、不含 `.gitignore` 排除的檔案）做成一個快照 commit，父 commit 是 `HEAD`，作者 `basalt-dispatch`，不在任何分支上，不動主 checkout 的 index 與 stash；乾淨時直接用 `HEAD`。
   - `--from-head` 從 `HEAD` 開始。repo 沒有任何 commit 時拒絕。
   - `git worktree add --detach $STATE_DIR/worktrees/<id> <base>`。worktree 的 `HEAD` 就是 base，所以 `diff HEAD` 只會有 opencode 的改動。
6. 建任務目錄（§6）：複製工具清單到 `gate/tools.json`、prompt 到 `prompt.txt`；建任務專屬的 opencode 設定目錄；寫 `meta.json`（狀態 `starting`）。
7. 在新的 session 啟動背景 runner，把鎖交給 runner。
8. 最多等 25 秒，直到 gate 寫出 `gate/ready`：
   - `ready` 的 `ok` 為 false（gate 設定不齊）就取消任務並失敗；
   - 任務在這之前結束（例如 runner 20 秒內沒看到 `ready`，§7）就印出原因與 opencode stderr 的最後 15 行後失敗；
   - 成功時印出任務 ID、worktree，以及「用背景執行 `wait`」的下一步。

## 6. 任務目錄 `$STATE_DIR/tasks/<id>/`

| 路徑 | 內容 |
|---|---|
| `meta.json` | 任務 ID、標題、worktree、主 checkout、base commit、是否 in-place、是否 no-reviewer、審核者模型與時限、opencode 模型、監督者（`pid:啟動時間`）、opencode 與 runner 的 PID、開始時間、`--timeout`、累計等待審核秒數、狀態、結束碼、原因、結束時間；`apply`／`discard` 後加上 `outcome` |
| `prompt.txt` | 任務 prompt |
| `opencode.out`、`opencode.err` | opencode 的 stdout 與 stderr |
| `runner.log` | runner 自己的輸出 |
| `reviewer.log` | 每次呼叫審核者：SEQ、規則、耗時、花費、結論、理由或錯誤（JSON 一行一筆） |
| `opencode-config/` | 任務專屬設定目錄：`~/.config/opencode/` 裡 `plugin`、`plugins` 以外的項目都 symlink 過來（包括 `opencode.json`），再放 `plugins/gate.js`。使用者自己的 opencode plugin 不帶進任務 |
| `cancel` | `cancel` 指令寫的旗標檔 |
| `gate/` | 與 gate plugin 交換的檔案，內容見 [gate.md §4](gate.md#4-gate-plugin)：`ready`、`tools.json`、`pending/`、`review/`、`asked/`、`decisions/`、`done/`、`waiter`、`allow.json`、`audit.jsonl` |

## 7. runner、任務狀態與收尾

runner（`gatectl.py runner`）在背景執行：

- 啟動 `opencode run --standalone --archived --auto --model <模型> --title <標題> -- <prompt>`，工作目錄是 worktree。環境變數只保留 `PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LANGUAGE`、`LC_*`、`TZ`、`TMPDIR`、`TERM`、`COLORTERM`、`XDG_*`、proxy 變數、`SSL_CERT_*`、`NODE_EXTRA_CA_CERTS`、`GOPATH`、`GOCACHE`、`GOMODCACHE`、`PIP_*`、`npm_config_*`、`VIRTUAL_ENV`、`PYTHONPATH`、`JAVA_HOME`、`CARGO_HOME`、`RUSTUP_HOME`（測試另可用 `BASALT_PASS_ENV` 指定要帶的變數）。其他一律不帶，包括 Claude Code 帶來的 `CLAUDE*`、`SSH_AUTH_SOCK` 與各種 API key。另外設：
  - `OPENCODE_CONFIG_DIR=<任務>/opencode-config`
  - `BASALT_GATE_DIR`、`BASALT_GATE_WORKTREE`、`BASALT_GATE_MAIN`、`BASALT_GATE_STATE`、`BASALT_GATE_SUPERVISOR`；`--in-place` 時加 `BASALT_GATE_INPLACE=1`
  - `PYTHONDONTWRITEBYTECODE=1`，免得 `__pycache__` 混進 diff
- 每 0.5 秒檢查一次：
  - 20 秒內沒出現 `gate/ready`：結束 opencode，任務 `failed`。
  - opencode 結束：結束碼 0 為 `done`，否則 `failed`。
  - 出現 `cancel` 檔：結束 opencode，任務 `cancelled`。
  - 有未決的送審請求時狀態為 `waiting-approval`，否則 `running`。
  - 逾時：只累計沒有未決請求的時間，超過 `--timeout` 就結束 opencode，任務 `failed`（結束碼 124）。等待審核的時間另記在 `approval_wait_sec`。
  - 處理送審請求（[gate.md §5](gate.md#5-送審請求的處理)）。
- 結束時記下結束時間與結果，釋放鎖。

**任務狀態**：`starting` → `running` ⇄ `waiting-approval` → `done`、`failed` 或 `cancelled`。

**`apply`**：把 worktree 的所有改動（含新檔、刪除、執行權限）相對 base 做成 patch，套到主 checkout 的工作目錄，不動 index、不 commit。主 checkout 的 `HEAD` 在任務開始後動過時印出提示。直接套用失敗（主 checkout 在派工後又改過同一個檔）時，逐檔三方合併（基準是 base）：先全部試一次，任何一個檔衝突、主 checkout 也新增了同名的不同檔、被刪的檔在主 checkout 有改動，或遇到不支援的變更，就什麼都不改，保留 worktree 與 patch，結束碼 1；全部乾淨才寫入。成功後刪除 worktree，在 `meta.json` 記 `outcome: applied`，印出主 checkout 的 `git status --short`。

**`discard`**：記 `outcome: discarded`，強制刪除 worktree。

## 8. 監督者、通知與連線

- **監督者**：`start` 取環境變數 `CLAUDE_PID`（Claude Code 桌面 app 與終端機 CLI 都在 Bash 工具的環境裡設它）；沒有時往上找最近一個名為 `claude` 的父程序。記成 `pid:啟動時間`（Linux 讀 `/proc/<pid>/stat` 第 22 欄，其他平台用 `ps -o lstart`）。
- **在線判斷**：Linux 上 PID 存在且啟動時間相同才算在線；其他平台 gate 只檢查 PID 存在。監督者離線時，gate 自動拒絕送審請求（[gate.md §4](gate.md#4-gate-plugin) G8）。
- **通知**：Claude 用 Claude Code 的背景執行（`run_in_background`）掛 `wait`。`wait` 只在出現 `needs-claude` 的請求或任務結束時結束，例行審核由審核者處理，不會叫醒 Claude。`wait` 一結束，Claude Code 就在 Claude 當下的工具呼叫結束後叫醒它。

## 9. 清理

`start` 取鎖時與 `status` 時，刪除結束超過 7 天、而且 worktree 已不存在（或是 `--in-place`）的任務目錄。worktree 還在的任務目錄不刪。

## 10. delegate skill

`skills/delegate/SKILL.md`，`allowed-tools: Bash(basalt-dispatch *)`。

1. 寫自足的 prompt：目標、相關檔案、介面、限制，以及要 opencode 執行的驗證指令。
2. `start`，記下任務 ID。一次一個任務；結束碼 5 表示已有任務在跑。
3. 用背景執行掛 `wait`，然後繼續別的事或結束回合；不輪詢、不在前景等。任務進行中要跑很長的指令時也用背景執行，免得延遲通知。
4. 被叫醒時看結束碼。3：依 SEQ 逐一 `approve`、`deny`，拿不定的 `ask` 後問使用者，都處理完再背景掛 `wait`。判斷準則見 [gate.md §7](gate.md#7-判斷準則)，問使用者的方式見 [gate.md §8](gate.md#8-升級給使用者)。0 或 1：審查。
5. 審查：用 `diff` 看完整 diff，自己跑測試，不採信 opencode 的回報；再 `apply`（不 commit）、修正，或 `discard`。
6. 總結：派了什麼、檢查了什麼、改了什麼、改動未 commit，以及送審的數量與審核者、Claude、使用者各決定了幾個（`log`）。

## 11. hooks

`hooks/hooks.json`：

- **SessionStart**（`startup|resume|clear`，時限 20 秒）執行 `hooks/session-start.sh`，永遠以 0 結束、不擋 session：
  - 找不到 `basalt-connect` 或 opencode：給使用者一則訊息，告訴 Claude 這次不能派工。
  - `basalt-connect ensure` 成功：告訴 Claude 可以派工，再附上 `gatectl.py session-info` 的結果：未結束的任務（含正在等使用者回答的請求），以及已結束但還沒 `apply`／`discard`、worktree 仍在的任務。
  - `ensure` 回傳 2：請使用者在終端機執行 `basalt-connect login`，告訴 Claude 不能派工。
  - 其他錯誤：顯示錯誤，告訴 Claude 不能派工。
- **Stop**（時限 15 秒）執行 `python3 -I ${CLAUDE_PLUGIN_ROOT}/lib/gatectl.py stop-hook`：對每個監督者就是這個 Claude Code、還沒結束的任務檢查兩件事，任一成立就回傳 `{"decision":"block","reason":…}` 說明該做什麼：有 `needs-claude` 的請求（「先決定，或 `ask` 後再問使用者」）；沒有活著的 waiter（「用背景執行掛 `wait`」）。輸入的 `stop_hook_active` 為 true 時不擋，避免無限迴圈。

## 12. 安裝

- 這個 repo 是 plugin marketplace（`.claude-plugin/marketplace.json`，名稱 `basalt-worker`，plugin 來源 `./claude-plugin`）。
- 安裝：桌面 app 的 Plugins 介面加入這個資料夾的 marketplace，或 `claude plugin marketplace add <repo>` 加上 `claude plugin install basalt@basalt-worker`。
- 來源是本機資料夾，Claude Code 直接讀這個資料夾，改了之後在下一個 session（或 `/reload-plugins`）生效。
- 需求：`basalt-connect`、opencode 2.x（已設定 basalt provider）、Claude Code CLI（`claude`，已登入，審核者用；沒有就只能用 `--no-reviewer`）、git、python3 3.8 以上、bash。

## 13. 測試

- `claude-plugin/tests/dispatch-test.sh [名稱…]`：用 `tests/fakes/` 的假 opencode、假審核者、假 basalt-connect 測 dispatch，包含 gate.md 裡 T20、T24、T25、T31 的流程。每次修改都重跑。
- `claude-plugin/tests/sdk-session.py`：驅動一個長駐的 SDK 模式 Claude Code session（桌面 app 用的模式），測 hooks 與被叫醒的流程。升級 Claude Code 後重跑。

| ID | 情境 | 預期 | 測試方式 |
|---|---|---|---|
| T9 | plugin 沒載入 | `start` 在 25 秒內失敗，opencode 被終止 | dispatch |
| T11 | 執行 `run`；已有任務時再 `start` | 分別回傳 2 與 5 | dispatch |
| T14 | Claude Code session：一個升級的請求 | 背景 `wait` 叫醒 session，Claude 決定，任務完成後審查並 `apply` | SDK session |
| T15 | 同一任務連續兩個必升級的請求 | `wait` 回傳 3，依 SEQ 印出兩個；決定後重掛 `wait`，結束時回傳 0 | dispatch |
| T16 | Claude Code 裡有任務在跑、沒掛 `wait` 就要結束回合 | Stop hook 擋下一次 | dispatch（hook）、SDK session |
| T27 | `ask` 後背景掛 `wait` 結束回合，期間又出現一個升級請求；新 session 開啟時有留下的任務 | Stop hook 不擋；新請求讓 `wait` 回傳 3；`approve --by user` 生效；SessionStart 列出留下的任務 | dispatch（hook）、SDK session |
| T28 | `wait` 回傳 3 後沒決定也沒 `ask` 就要結束回合；session 關掉後才出現送審請求 | Stop hook 擋下；session 關掉後的請求以 `supervisor-offline` 拒絕，opencode 繼續 | dispatch（hook）、SDK session |

dispatch 測試另外涵蓋：取消、逾時、髒的 checkout、`--from-head`、`--in-place`、同一行衝突、不同行自動合併、非 git 目錄、在 repo 外以任務 ID `apply`／`discard`、`session-info`。

## 14. 限制

| 項目 | 說明 | 處理方式 |
|---|---|---|
| 一次一個任務 | 鎖住 `$STATE_DIR/lock/`，配合 basalt 一次只處理一個請求 | 接受 |
| 使用者不在 | 升級後沒人回答，任務一直停著並佔著鎖 | `status` 與 SessionStart 會列出；需要時 `cancel` |
| 通知延遲 | Claude 在跑很長的前景指令時，通知要等它結束 | skill 要求任務進行中的長指令用背景執行 |
| 平台 | `basalt-dispatch` 是 bash，原生 Windows 不能用；監督者判斷在沒有 `/proc` 的平台只檢查 PID | 見 [SPEC.md §6](../SPEC.md#6-版本與平台) |

## 15. 設計決定

| 項目 | 決定 | 理由 |
|---|---|---|
| 派工的工作目錄 | 獨立 git worktree，從目前的 checkout（含未 commit 的改動）開始，由 Claude 審查後套回 | 不動使用者的 checkout；未 commit 的工作也能派 |
| 派工方式 | 非同步：`start` 加背景 `wait`，Claude 不輪詢，不用 channel 推送 | 桌面 app 的 session 載入不了 channel |
| 支援的 Claude Code | 桌面 app 與終端機 CLI | |

## 16. 已知問題與待辦

1. **Claude 在 worktree 裡跑測試會跳權限提示。** worktree 不在 Claude Code session 的工作目錄內，`cd <worktree> && pytest` 需要核准（headless 模式直接被拒）。候選做法：`basalt-dispatch check TASK -- CMD` 在 worktree 裡跑檢查，或把 worktree 放到 repo 裡（例如 `.git/basalt-worktrees/`）。
2. **使用者訊息裡已寫明的指令，Claude 會直接以 `--by user` 放行**，不另外 `ask`。skill 要明講這種情況可不可以。
3. **Stop hook 擋下時，Claude Code 介面顯示「stop hook problem」**，雖然那是預期的提醒。要試別的輸出方式是否顯示得比較好。
4. **Windows 的監督者判斷沒測過**：gate 在沒有 `/proc` 的平台只檢查 PID 是否存在。

## 附錄：依賴的外部行為

依賴下列 opencode v2.5.1 與 Claude Code 2.1.346 的行為，升級任一方後要重新確認（§13）。gate plugin 依賴的 opencode 行為見 [gate.md 附錄](gate.md#附錄依賴的外部行為)。

**opencode**

- `opencode run [flags] -- <訊息>`：`--standalone`（私有 server）、`--archived`、`--auto`（自動核准沒被 deny 的權限）、`--model`、`--title`；最終回答在 stdout，成功結束碼 0。
- 只設 `OPENCODE_CONFIG_DIR` 會取代全域設定，所以任務設定目錄要 symlink 原本的 `opencode.json`。

**Claude Code**

- plugin：`.claude-plugin/plugin.json`；`hooks/hooks.json`；`skills/<名稱>/SKILL.md`；`bin/` 加進 Bash 工具的 PATH；`${CLAUDE_PLUGIN_ROOT}`。
- SessionStart hook：結束碼 0 時 stdout 純文字成為 Claude 的 context；JSON 可帶 `hookSpecificOutput.additionalContext`（給 Claude）與 `systemMessage`（給使用者）；非零結束碼不擋 session。
- Stop hook：輸出 `{"decision":"block","reason":…}` 會擋下回合結束並把 reason 交給 Claude；再次觸發時輸入帶 `stop_hook_active: true`。
- 桌面 app 與 CLI 都在 Bash 工具的環境變數 `CLAUDE_PID` 放 session 主程式的 PID，每個 session 一個程序。
- 背景指令結束後，通知在 Claude 當下的工具呼叫結束時送到，並叫醒閒置的 session。
- 桌面 app 以 SDK 模式（`stream-json`）啟動 session，不會傳 `--channels`，所以載入不了 channel。
