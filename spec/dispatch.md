# 派工（opencode dispatch）

總覽見 [SPEC.md](../SPEC.md)；安裝與測試指令見 [docs/operations.md](../docs/operations.md)。

## 1. 目的與責任

讓 Claude Code 把範圍明確的工作交給 opencode：在獨立的 git worktree 裡背景執行，只在有升級請求或任務結束時叫醒 Claude，由 Claude 審查後套回或丟棄。包含 plugin `basalt`（`claude-plugin/`）的 `basalt-dispatch`、`gatectl.py`（runner）、delegate 與 status skill、SessionStart 與 Stop hook。opencode 執行期間每個操作的分類與審核見 [gate.md](gate.md)。

```mermaid
sequenceDiagram
  participant C as Claude（delegate skill）
  participant D as basalt-dispatch
  participant R as runner
  participant O as opencode + gate plugin
  C->>D: start
  D->>D: 建 worktree、任務目錄
  D->>R: 背景啟動 runner
  R->>O: opencode run
  C->>D: wait（背景執行）
  loop 每次有升級請求
    D-->>C: 結束碼 3
    C->>D: approve / deny / ask
    C->>D: 再掛 wait（背景執行）
  end
  O-->>R: opencode 結束
  D-->>C: 結束碼 0 或 1
  C->>D: diff，自己跑測試
  C->>D: apply（不 commit）或 discard
```

## 2. 介面

**`basalt-dispatch` 指令**：

| 指令 | 作用 | 結束碼 |
|---|---|---|
| `start [--title T] [--timeout SEC] [--from-head] [--in-place] [--no-reviewer] [--verify CMD] [--queue] [--batch ID] [PROMPT…]` | 啟動或排入任務（§3.1）；prompt 取自參數或 stdin。印出任務 ID 與 worktree（排隊時另印 `status: queued` 與 `batch`） | 0 已啟動或已排入佇列；1 前提不符或失敗；5 未帶 `--queue` 且執行位置已被佔用 |
| `wait TASK [TASK…]` / `wait --batch BATCH_ID` | 等到目標任務全部結束，或任一任務出現 `needs-claude` 的請求，沒有時間上限；有請求時標明 TASK 並依 SEQ 印出每一個 | 0 全部完成；1 任一失敗、逾時、取消或找不到任務；3 有 `needs-claude` 的請求 |
| `check TASK\|WORKTREE -- CMD [ARGS…]` | 在任務 worktree 內執行驗收指令（拒絕主 checkout） | 同 CMD 的結束碼；1 任務不存在或目標為主 checkout |
| `pending TASK` | 列出未決的送審請求與狀態 | 0 |
| `approve TASK SEQ --note MSG [--by user] [--pattern GLOB]` | 放行一個請求（規則見 [gate.md §3.2](gate.md#32-送審與決定)） | 0；1 請求不存在、狀態不對或 `--pattern` 不合規定 |
| `deny TASK SEQ [--by user] [--note MSG] MESSAGE` | 拒絕一個請求；`MESSAGE` 原文傳給模型 | 同上 |
| `ask TASK SEQ --note MSG` | 標記「已問使用者」 | 0；1 請求不存在或狀態不對 |
| `cancel TASK` | 結束 opencode 或取消尚未啟動的 `queued` 任務，任務 `cancelled`；worktree 保留 | 0 |
| `log TASK` | 稽核統計、每個送審請求與理由、審核者錯誤、`verify.log`、opencode 完整輸出 | 0 |
| `tools [--since Nd]` | 最近被 H4 擋下的工具名稱與次數（預設 7 天） | 0 |
| `diff TASK\|WORKTREE` | 任務的完整 diff（含新檔） | 0 |
| `apply TASK\|WORKTREE` | 套回主 checkout（§3.4） | 0；1 無法乾淨合併 |
| `discard TASK\|WORKTREE` | 刪除 worktree 與改動 | 0 |
| `list` | 目前 repo 的任務 worktree | 0 |
| `status` | 連線狀態、未結束的任務（監督者是否在線、有沒有人在 `wait`、各狀態的請求數）、任務 worktree | 0 |
| `run …` | 已移除，提示改用 `start` 加 `wait` | 2 |

**環境變數**：`BASALT_MODEL`（預設 `basalt/Qwen4-35B-A3B`）、`BASALT_DISPATCH_TIMEOUT`（預設 1800 秒）、`BASALT_STATE_DIR`（預設 `~/.cache/basalt-dispatch`）、`OPENCODE_BIN`、`BASALT_CLAUDE_BIN`、`BASALT_GATE_CONFIG`。

**名詞與位置**：

| 名詞 | 定義 |
|---|---|
| 任務 ID | `<repo 名稱>-<YYYYMMDD-HHMMSS>-<pid>`（`--in-place` 時用目前目錄名稱） |
| worktree | `$STATE_DIR/worktrees/<id>/`；`--in-place` 時就是目前目錄 |
| 主 checkout | worktree 所屬 repo 的主要工作目錄，`apply` 的目的地 |
| 任務目錄 | `$STATE_DIR/tasks/<id>/`：`meta.json`（狀態、結果、`batch`、`verify` 結果、`apply`／`discard` 的 outcome）、`prompt.txt`、`verify.log`（有設 `--verify` 時）、opencode 與 runner、審核者的 log、任務專屬的 opencode 設定目錄，以及與閘門交換檔案的 `gate/`（[gate.md §2](gate.md#2-介面)） |
| 佇列檔 | `$STATE_DIR/queue.json`（搭配 `$STATE_DIR/queue.lock` 互斥鎖）：依 FIFO 記錄等待執行的 `queued` 任務 ID |
| 監督者 | 執行 `start` 的 Claude Code 主程式，以 PID 加啟動時間識別 |

## 3. 行為

### 3.1 啟動

- 前提，任一項不符就不啟動：opencode 主版本是 2；找得到監督者；閘門設定檔格式正確；沒有 `--no-reviewer` 時，`claude` CLI 已登入。
- 先執行 `basalt-connect ensure`，失敗就不啟動。
- 一個執行位置（slot，`concurrency = 1`）：鎖代表目前正在呼叫伺服器的執行位置。預設未帶 `--queue` 時，執行位置已被佔用直接回傳 5；帶 `--queue`（可搭配 `--batch ID`）時，若目前執行位置空閒且佇列為空則立即啟動，否則先依派工當下的主 checkout 建立獨立 worktree 與任務目錄，將狀態標為 `queued` 並以互斥鎖安全附加至 `$STATE_DIR/queue.json` 後回傳 0。
- worktree 預設從主 checkout 目前的內容開始，包含未 commit 的改動與未追蹤的檔案，不含 `.gitignore` 排除的檔案；不動主 checkout 的 index 與 stash。`--from-head` 從 `HEAD` 開始。`--in-place` 不建 worktree，直接在目前目錄工作。
- opencode 25 秒內沒載入閘門，就結束它並回傳失敗。

### 3.2 執行中

- opencode 在 worktree 裡以 `opencode run` 執行，用任務專屬的設定目錄：沿用使用者的 opencode 設定（含 basalt provider），但不帶使用者自己的 opencode plugin，另外載入閘門。
- 任務狀態：`queued` → `starting` → `running` ⇄ `waiting-approval`／`waiting-user` → `done`、`failed` 或 `cancelled`。有 `reviewing` 或 `needs-claude` 未決請求時為 `waiting-approval`；所有未決請求皆為 `needs-user`（已由 `ask` 標記、專等使用者回答）時為 `waiting-user`。
- 逾時（`--timeout`）只計沒有送審請求在等的時間，超過就結束 opencode，任務 `failed`。等待審核與等待使用者的時間皆不計入。
- runner 依序處理送審請求，同一時間只處理一個（[gate.md §3.2](gate.md#32-送審與決定)）。
- 獨立驗收（`--verify CMD`）：opencode 正常結束（exit 0，`status` 為 `done`）後，runner 自動於 worktree 內以獨立子進程執行 `--verify` 指令（套用同樣的 `child_env`，加上逾時上限），將輸出寫入 `verify.log`，把結束碼與異常原因記進 `meta.json`，並在 `summary()` 明確標示 `verify: PASSED (exit 0)` 或 `verify: FAILED (exit N)` 與輸出尾段。不做自動重試；驗收失敗時任務仍保持 `done` 並保留 worktree 供審查或修正。
- 一個執行位置（slot，FIFO 佇列）：執行位置鎖定義為「正在呼叫伺服器的任務」，佇列依先進先出推進。任務處於 `waiting-approval`（含 `reviewing` 與 `needs-claude`）時繼續佔用執行位置；任務進入 `waiting-user`（僅剩 `needs-user` 請求、不呼叫伺服器）時釋放執行位置，立即啟動下一個未被取消的 `queued` 任務。為免同時存在的 opencode 行程失控，已釋放執行位置的 `waiting-user` 任務上限為 **2** 個；達上限時不再釋放位置（待已釋放數低於 2 時自動釋放並推進佇列）。`status` 依是否釋放位置分別顯示為 `waiting-user (slot released)` 與 `waiting-user (holding slot)`。使用者決定後任務直接恢復執行、不重新排隊（若執行位置空閒則重新取鎖；若由其他任務佔鎖則不搶鎖，由 basalt 端自然依序處理請求，且結束時不釋放其他任務的鎖）。持鎖任務完全結束（含 `--verify`）後釋放執行位置並啟動下一個 `queued` 任務；若持鎖或已釋放位置的 runner 意外終止，`wait`、`cancel` 與排程檢查會偵測並回收狀態、推進佇列，避免死鎖或永久佔用上限。

### 3.3 叫醒 Claude

- Claude 用 Claude Code 的背景執行掛 `wait`。`wait` 只在出現 `needs-claude` 的請求或任務結束時結束；審核者處理掉的例行請求不會叫醒 Claude。任務因 `waiting-user` 釋放執行位置不改變叫醒條件。
- 批次等待（`wait --batch BATCH_ID` 或 `wait TASK1 TASK2 …`）：會替所有尚未結束的目標任務登記 `gate/waiter`（結束時清理）。期間只要任一任務出現 `needs-claude` 請求，立刻以結束碼 3 回傳並標明對應的 `TASK` 與每個 `SEQ`；若批次中單一任務失敗或逾時，仍繼續跑完佇列裡其餘任務，待全部任務進入結束狀態後一次彙整每題狀態、耗時統計、`verify` 結果、審核次數、`diff --stat` 與精簡回答。若有 `done` 任務的 `--verify` 失敗，批次摘要標題會顯示 `(K verify failed)`（例如 `batch b7: 3/3 done (1 verify failed), 0 failed, 0 cancelled`）；全部為 `done` 時結束碼仍回傳 0（避免與任務失敗混淆；驗收結果只看摘要），否則回傳 1。
- `wait` 結束後，Claude Code 在 Claude 當下的工具呼叫結束時叫醒它。
- `wait` 發現執行中任務的 runner 已不在時，把該任務標成 `failed` 並推進佇列，依整體結果回傳。
- 監督者取自環境變數 `CLAUDE_PID`，沒有時往上找名為 `claude` 的父程序。監督者離線時，閘門自動拒絕送審請求。

### 3.4 收尾

- 摘要內容（`summary()`）：任務摘要列出耗時、`verify` 結果（有設 `--verify` 時）、審核次數、`diff --stat` 與精簡回答。耗時將排隊時間（派工排隊到實際啟動 opencode）、執行時間（啟動 opencode 到結束，不含排隊時間）、等待審核時間與等待使用者時間分開呈現。批次摘要標題彙整各狀態數量，並於有 `done` 任務驗收失敗時加上 `(K verify failed)`（結束碼仍為 0，驗收結果只看摘要）。
- `apply`：把 worktree 相對起點的所有改動（含新檔、刪除、執行權限）套到主 checkout 的工作目錄，不動 index、不 commit。主 checkout 在派工後也改過同一個檔時嘗試合併；只要有一個檔無法乾淨合併，就什麼都不改，保留 worktree，回傳 1。成功後刪除 worktree。
- `discard`：刪除 worktree 與它的改動。
- `diff`、`check`、`apply`、`discard` 可用任務 ID 或 worktree 路徑，從任何目錄都能執行；主 checkout 本身一律拒絕。
- 結束超過 7 天、worktree 已不存在的任務目錄，在下次 `start` 或 `status` 時刪除。

### 3.5 delegate skill

`skills/delegate/SKILL.md`，只允許 Claude 執行 `basalt-dispatch`：

- 委派門檻：單檔小改或「寫規格＋審查成本 ≥ 實作量」直接自己做；優先委派給 1 份規格對多模組、已有大測試套件、大量樣板／移植，以及唯讀偵察（掃大專案或長 log 產出精簡摘要回報給 Claude）。

1. 寫自足的 prompt：目標、相關檔案、介面、限制、通用邊界自檢提示（極端數值／`-0.00`、互斥或半套設定、非預期路徑／目錄／格式錯誤），以及要 opencode 執行的驗證指令。
2. `start`（有驗證指令時優先帶 `--verify CMD` 由 runner 獨立驗收；多模組獨立任務可用 `--queue --batch ID` 一輪批次排隊），記下任務 ID。
3. 用背景執行掛 `wait TASK`（批次時用 `wait --batch ID` 或 `wait TASK1 TASK2 …`），然後繼續別的事或結束回合；不輪詢。任務進行中要跑很長的指令時也用背景執行，免得延遲通知。
4. 結束碼 3：依 SEQ 逐一決定（判斷準則見 [gate.md §3.4](gate.md#34-判斷準則與升級給使用者)），都處理完再掛 `wait`。結束碼 0 或 1：審查。
5. 審查：看完整 diff（超過約 150 行時優先派乾淨上下文的 Reviewer Subagent 讀 `diff` 對照合約審查，只回報結論與具體缺陷清單以保持主對話精簡）、確認 `--verify` 結果或用 `basalt-dispatch check TASK -- CMD` 補跑測試，不採信 opencode 的回報；再逐題 `apply`（不 commit，三路合併）、修正，或 `discard`。
6. 總結：派了什麼、檢查了什麼、改了什麼、改動未 commit，以及送審數量與各由誰決定。

status skill（`/basalt:status`，只能使用者叫用）執行 `basalt-dispatch status`。

### 3.6 hooks

- **SessionStart**（啟動、恢復、清除 session 時）：執行 `basalt-connect ensure`。成功就告訴 Claude 可以派工，並列出還沒結束的任務（含 `queued` 排隊中與正在等使用者回答的請求），以及已結束但還沒 `apply`／`discard` 的任務。需要登入時請使用者執行 `basalt-connect login`；找不到 `basalt-connect`、opencode 或其他錯誤時，告訴 Claude 這次不能派工。永遠不擋 session。
- **Stop**（Claude 要結束回合時）：這個 session 派出的、還沒結束的任務（含 `queued` 排隊中與 `waiting-user`）中，只要有 `needs-claude` 的請求，或沒有人在 `wait`，就擋下並說明該做什麼。沒有人在 `wait` 的任務若屬於同一個 `batch`，會依批次合併成一句提醒並列出所有任務 ID（只提示一次 `wait --batch`）；未屬批次的任務仍逐一列出。同一輪已擋過一次（`stop_hook_active`）就不再擋。

## 4. 安全考量

- opencode 只拿到白名單內的環境變數（`gatectl.py` 的 `child_env`）：不帶 Claude Code 的 `CLAUDE*`、`SSH_AUTH_SOCK` 與任何 API key。
- 使用者自己的 opencode plugin 不載入任務：plugin 在 opencode 程序裡執行任意程式碼，閘門管不到。
- worktree 的快照不含 `.gitignore` 排除的檔案，所以 `.env`、`secrets/` 這類檔案不會出現在 worktree 裡。
- `apply` 之前主 checkout 完全不變；`apply` 也不碰 index，不 commit。

## 5. 設定

- 環境變數見 §2。
- 閘門設定檔 `~/.config/basalt/gate.json` 見 [gate.md §5](gate.md#5-設定)。
- 需求：`basalt-connect`、opencode 2.x（已設定 basalt provider）、Claude Code CLI（已登入，審核者用；沒有就只能用 `--no-reviewer`）、git、python3 3.8 以上、bash。

## 6. 驗收條件

| ID | 情境 | 預期 |
|---|---|---|
| T9 | 閘門沒載入 | `start` 在 25 秒內失敗，opencode 被結束 |
| T11 | 執行 `run`；已有任務時再 `start` | 分別回傳 2 與 5 |
| T14 | Claude Code session 裡有一個升級的請求 | 背景 `wait` 叫醒 session，Claude 決定，任務完成後審查並 `apply` |
| T15 | 同一任務連續兩個必升級的請求 | `wait` 回傳 3，依 SEQ 印出兩個；決定後重掛 `wait`，結束時回傳 0 |
| T16 | 有任務在跑、沒掛 `wait` 就要結束回合 | Stop hook 擋下一次 |
| T27 | `ask` 後背景掛 `wait` 並結束回合，期間又出現一個升級請求；新 session 開啟時有留下的任務 | Stop hook 不擋；新請求讓 `wait` 回傳 3；`approve --by user` 生效；SessionStart 列出留下的任務 |
| T28 | `wait` 回傳 3 後沒決定也沒 `ask` 就要結束回合；session 關掉後才出現送審請求 | Stop hook 擋下；session 關掉後的請求以 `supervisor-offline` 拒絕，opencode 繼續 |
| T38 | `start --verify "python3 -m unittest …"` 通過與失敗兩種情境；批次中全部 `done` 但其中 1 題 `--verify` 失敗；`basalt-dispatch check TASK -- …` 與對主 checkout 執行 `check` | `summary()` 正確顯示獨立驗收結果（`verify: PASSED`／`FAILED` 與輸出尾段）；批次標題含 `1 verify failed` 且 `wait --batch` 結束碼仍為 0；`check` 在 worktree 內執行並回傳對應結束碼，對主 checkout 拒絕 |
| T39 | 連續 `start --queue --batch b1` 派入 3 個獨立任務；第 2 題失敗；其中 1 題觸發 `needs-claude`；對 `queued` 任務執行 `cancel`；以 `wait --batch` 等待時及無人等待 3 題批次時觸發 Stop hook | 任意時刻最多 1 個未等使用者的 opencode；排隊任務的摘要分開顯示排隊與執行秒數（第 2 題的執行秒數不含第 1 題）；第 2 題失敗後第 3 題仍完成且 `wait --batch` 一次回報 3 題摘要；`needs-claude` 以結束碼 3 叫醒並指出 TASK 與 SEQ；`cancel` 可直接取消 `queued` 任務；`wait --batch` 期間 Stop hook 不擋，無人等待時同批次 3 題合併成一句提醒（只含一次 `wait --batch`） |
| T41 | 佇列派入 A、B：A 觸發 `needs-claude` 後再以 `ask` 標為 `needs-user`，之後 `approve --by user`；另佇列派入 A–D，使 A、B、C 依序進入 `needs-user` | A 處於 `needs-claude` 時 B 不啟動；A 轉為 `needs-user` 後狀態顯示 `waiting-user (slot released)` 且 B 立即啟動，核准後 A 恢復並完成、`wait --batch` 回報兩題並另列等待使用者時間；等使用者達上限 2 時第 3 題保持 `waiting-user (holding slot)`、D 留在佇列，待前兩題其一恢復或結束後第 3 題自動釋放位置並啟動 D |

另外：取消、逾時、主 checkout 有未 commit 的改動、`--from-head`、`--in-place`、同一行衝突時 `apply` 不改任何檔、不同行自動合併、非 git 目錄、在 repo 外以任務 ID `apply`／`discard`、SessionStart 列出留下的任務。

## 7. 限制

| 項目 | 說明 |
|---|---|
| 一個執行位置（slot），支援本地排隊與等使用者釋放 | 配合 basalt 一次只處理一個請求（`concurrency = 1`），同時最多 1 個未等使用者的任務佔用執行位置；專等使用者的 `waiting-user` 任務最多可由 2 個釋放位置讓佇列繼續推進，恢復時可能短暫與當前任務共由伺服器端依序處理 |
| 使用者不在 | `ask` 後沒人回答，任務進入 `waiting-user` 並釋放執行位置（最多 2 個，達上限後仍佔鎖）；未 `ask` 的 `needs-claude` 則一直佔鎖。`status` 與 SessionStart 會列出，需要時 `cancel` |
| 通知延遲 | Claude 在跑很長的前景指令時，通知要等它結束 |
| 平台 | `basalt-dispatch` 是 bash，原生 Windows 不能用；監督者在線的判斷在 Linux 比對 PID 與啟動時間，其他平台只檢查 PID |

## 8. 設計決定

| 項目 | 決定 | 理由 |
|---|---|---|
| 工作目錄 | 獨立 git worktree，從目前的 checkout（含未 commit 的改動）開始，審查後套回 | 不動使用者的 checkout；未 commit 的工作也能派 |
| 派工方式 | 非同步：`start` 加背景 `wait`，不輪詢、不用 channel 推送 | 桌面 app 的 session 載入不了 channel |
| `apply` 衝突 | 全有或全無 | 不讓主 checkout 停在一半套用的狀態 |
| 支援的 Claude Code | 桌面 app 與終端機 CLI | |

## 9. 已知問題與待辦

1. **使用者訊息裡已寫明的指令，Claude 會直接以 `--by user` 放行**，不另外 `ask`。skill 要明講可不可以。
2. **Stop hook 擋下時，介面顯示「stop hook problem」**，雖然那是預期的提醒。要試別的輸出方式。
3. **Windows 的監督者判斷沒測過。**

## 附錄：依賴的外部行為

opencode v2.5.1 與 Claude Code 2.1.346 的下列行為，升級後要重新確認。

- `opencode run --standalone --archived --auto --model M --title T -- <訊息>`：最終回答在 stdout，成功結束碼 0。
- 只設 `OPENCODE_CONFIG_DIR` 會取代全域設定，所以任務設定目錄要連結原本的 `opencode.json`。
- Claude Code plugin 結構：`.claude-plugin/plugin.json`、`hooks/hooks.json`、`skills/<名稱>/SKILL.md`、`bin/` 加進 Bash 工具的 PATH、`${CLAUDE_PLUGIN_ROOT}`。
- SessionStart hook：結束碼 0 時 stdout 成為 Claude 的 context；JSON 可帶 `hookSpecificOutput.additionalContext`（給 Claude）與 `systemMessage`（給使用者）。
- Stop hook：輸出 `{"decision":"block","reason":…}` 會擋下回合結束；再次觸發時輸入帶 `stop_hook_active: true`。
- 桌面 app 與 CLI 都在 Bash 工具的環境變數 `CLAUDE_PID` 放 session 主程式的 PID。
- 背景指令結束後，通知在 Claude 當下的工具呼叫結束時送到，並叫醒閒置的 session。
- 桌面 app 以 SDK 模式啟動 session，不傳 `--channels`。
