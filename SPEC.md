# basalt-worker 規格總覽

## 1. 這份規格

- 規格由這份總覽和 `spec/` 底下的四份元件規格組成，合起來是目前實作的唯一參考。程式碼與規格不一致時視為錯誤，兩邊要改成一致。
- 只記錄目前的實作，不記錄歷史版本與實作過程；過去的狀態看 git 紀錄。
- 下一版要做的修改寫在根目錄的 `SPEC-next.md`。修改實作完成並合併之後，才把內容寫進這份總覽與 `spec/`，再刪除 `SPEC-next.md`。

| 文件 | 內容 |
|---|---|
| `SPEC.md`（本文件） | 目標與範圍、架構、安全層次、一次派工的流程、版本與平台、目錄結構、測試總覽 |
| [`spec/provider.md`](spec/provider.md) | LLM 服務：basalt、模型、API key、伺服器安裝、opencode 的 provider 設定 |
| [`spec/network.md`](spec/network.md) | 網路：Cloudflare Tunnel、Cloudflare Access、client `basalt-connect` |
| [`spec/dispatch.md`](spec/dispatch.md) | 派工：basalt-dispatch、任務 worktree、runner、delegate skill、hooks |
| [`spec/gate.md`](spec/gate.md) | 審核閘門：分類規則、gate plugin、審核者、升級、閘門設定檔 |

每份元件規格各有自己的驗收、限制、設計決定與已知問題。

## 2. 目標與範圍

這台機器用 basalt 提供 Qwen4-35B-A3B 推理服務。使用者的電腦透過 Cloudflare Access 與 Tunnel 連到它，opencode 用這個模型工作；Claude Code 再透過 plugin 把範圍明確的工作派給 opencode，並由一道審核閘門控管 opencode 能做的事。

不在範圍內：

- 多台 GPU、多模型切換、負載平衡
- 計費、用量配額、使用者管理介面
- 給無人值守程式用的服務權杖
- 修改 basalt 原始碼：它是子模組，固定在一個 commit
- 隔離 opencode 的檔案系統與網路（sandbox）：審核閘門是警報器，不是 sandbox（[gate.md §11](spec/gate.md#11-限制與風險)）

## 3. 架構

```
┌──────────── 使用者電腦 ─────────────────────────────────────┐
│ Claude Code ── basalt plugin                                │
│   └─ basalt-dispatch（派工）→ opencode（帶審核閘門）          │
│ opencode ──► http://127.0.0.1:18080/v1                      │
│ basalt-connect                                              │
│   └─ cloudflared access tcp，帶 Access 權杖（Google 登入）    │
└───────────────────┬─────────────────────────────────────────┘
                    │ HTTPS / WebSocket
                    ▼
        Cloudflare Access（只允許指定的 Google 帳號）
                    │
                    ▼ Cloudflare Tunnel（由伺服器主動連出）
┌──────────── 這台機器 ───────────────────────────────────────┐
│ cloudflared（systemd user 服務）──► tcp://127.0.0.1:8080     │
│ basalt serve（systemd user 服務）：只聽 127.0.0.1:8080，要 API key │
└─────────────────────────────────────────────────────────────┘
```

| 部分 | 元件 | 執行位置 | 規格 |
|---|---|---|---|
| LLM 服務 | basalt serve、模型、API key；opencode 的 basalt provider 設定 | 伺服器；使用者電腦的 opencode 設定 | [provider.md](spec/provider.md) |
| 網路 | cloudflared Tunnel、Cloudflare Access、`basalt-connect` | 伺服器、Cloudflare、使用者電腦 | [network.md](spec/network.md) |
| 派工 | `basalt-dispatch`、`gatectl.py`（runner）、delegate 與 status skill、SessionStart 與 Stop hook | 使用者電腦（Claude Code） | [dispatch.md](spec/dispatch.md) |
| 審核閘門 | `gate.js`（opencode 程序內）、審核者（`claude -p`）、閘門設定檔 | 使用者電腦 | [gate.md](spec/gate.md) |

各部分之間的介面：

- 派工 → 網路：`basalt-dispatch start` 與 SessionStart hook 執行 `basalt-connect ensure`，用結束碼判斷能不能派工。
- 派工 → LLM 服務：任務的 opencode 沿用使用者的 opencode 設定，透過 basalt provider 呼叫模型。
- 派工 ↔ 審核閘門：透過任務目錄的 `gate/` 交換檔案。dispatch 啟動 opencode 時用環境變數告訴 gate plugin 任務目錄、worktree 與監督者；gate 把送審請求寫進 `gate/pending/`；runner 呼叫審核者，`approve`、`deny` 寫入 `gate/decisions/`；`wait` 在有升級請求時叫醒 Claude。

## 4. 安全層次

| 層 | 機制 | 擋下什麼 | 規格 |
|---|---|---|---|
| 1 | Cloudflare Access + Google 登入 | 不在允許清單的人，請求到不了這台機器 | network.md |
| 2 | Tunnel，不開對外 port | 掃 port、直接打 IP；家用 IP 不暴露 | network.md |
| 3 | basalt 只聽 `127.0.0.1` | 區網內其他裝置 | provider.md |
| 4 | basalt `--api-key-file` | Access 設定出錯，或 client 本機轉送 port 被其他程式使用時的最後防線 | provider.md |
| 5 | `basalt-connect` 只綁 `127.0.0.1` | 區網內其他裝置借用使用者已登入的通道 | network.md |
| 6 | 審核閘門 | opencode 在任務 worktree 以外的操作，先經過規則、審核模型、Claude 與使用者 | gate.md |

## 5. 一次派工的流程

1. Claude Code 開 session 時，SessionStart hook 執行 `basalt-connect ensure`，讓本機轉送在背景跑起來，並告訴 Claude 能不能派工。
2. Claude 依 delegate skill 寫好自足的 prompt，執行 `basalt-dispatch start`：建立任務 worktree，啟動載入 gate plugin 的 opencode。然後用背景執行掛 `basalt-dispatch wait`。
3. opencode 透過 `127.0.0.1:18080` → Cloudflare → basalt 呼叫模型。
4. opencode 的每個工具呼叫與權限請求都先經過閘門分類：硬性禁止的拒絕、範圍內的放行，其餘送審。送審的先交給審核者；審核者拿不定或屬於必升級規則的，`wait` 叫醒 Claude 決定，Claude 也拿不定時問使用者。
5. 任務結束，`wait` 叫醒 Claude。Claude 看 diff、自己跑測試，再 `apply` 套回主 checkout（不 commit）或 `discard`。

## 6. 版本與平台

| 元件 | 版本 |
|---|---|
| basalt | 子模組 `basalt/`，commit `488350d31`（`v0.7.3-75-g488350d31`） |
| 模型 | Qwen4-35B-A3B，NVFP4 |
| cloudflared（伺服器） | 2026.12.0 |
| `basalt-connect` | 建置時取自 `git describe` |
| plugin `basalt` | 0.3.0 |
| opencode | v2.5.1（plugin 要求主版本 2） |
| Claude Code | 2.1.346 |

| 元件 | Linux | macOS | Windows |
|---|---|---|---|
| 伺服器（basalt、cloudflared 服務） | 這台機器，systemd user 服務 | — | — |
| `basalt-connect` | 有執行檔，已實測 | 有執行檔，未實測 | 有執行檔，未實測 |
| plugin（派工、審核閘門） | 已實測 | 未實測；需要 bash、python3、git | 原生不支援：`basalt-dispatch` 是 bash 腳本 |

## 7. 目錄結構

```
basalt-worker/
├── SPEC.md                        規格總覽（本文件）
├── SPEC-next.md                   下一版的規格變更（有排定的修改時才存在）
├── spec/
│   ├── provider.md                LLM 服務
│   ├── network.md                 網路
│   ├── dispatch.md                派工
│   └── gate.md                    審核閘門
├── .gitignore                     models/、bench-runs/、secrets/、client/dist/、.venv/
├── .gitmodules                    basalt 子模組
├── .claude-plugin/marketplace.json
├── basalt/                        子模組（basalt 原始碼與編譯產出）
├── models/                        模型檔（不進 git）
├── bench-runs/                    效能測試紀錄（不進 git）
├── secrets/basalt-api-key         basalt API key（不進 git，權限 600）
├── server/
│   ├── basalt.service             systemd user unit 範本
│   ├── cloudflared.service        systemd user unit 範本
│   ├── cloudflared.yml            Tunnel 設定
│   └── install.sh                 安裝 / 更新兩個服務
├── client/                        basalt-connect（Go）
│   ├── main.go                    參數、指令分派、結束碼
│   ├── commands.go                各指令
│   ├── cloudflared.go             找 cloudflared、版本檢查
│   ├── token.go                   讀 Access 權杖
│   ├── state.go                   背景轉送的狀態檔與 port 檢查
│   ├── proc_*.go                  各平台的程序控制
│   ├── main_test.go
│   ├── build.sh                   交叉編譯 6 個平台
│   ├── dist/                      編譯產出與 SHA256SUMS（不進 git）
│   ├── opencode.example.json
│   └── README.md
└── claude-plugin/                 Claude Code plugin「basalt」
    ├── .claude-plugin/plugin.json
    ├── bin/basalt-dispatch
    ├── lib/gatectl.py
    ├── opencode/gate.js
    ├── reviewer/prompt.md
    ├── hooks/hooks.json、session-start.sh
    ├── skills/delegate/、status/
    ├── tests/
    └── README.md
```

## 8. 測試總覽

| 部分 | 自動測試 | 其他測試 | 驗收表 |
|---|---|---|---|
| LLM 服務 | — | 手動 | [provider.md §6](spec/provider.md#6-驗收) |
| 網路 | `client/main_test.go`（`go test`；`client/build.sh` 會先跑） | 手動，各平台實機 | [network.md §5](spec/network.md#5-驗收) |
| 派工 | `claude-plugin/tests/dispatch-test.sh`（假 opencode、假審核者、假 basalt-connect） | `claude-plugin/tests/sdk-session.py` 驅動 SDK 模式的 Claude Code session | [dispatch.md §13](spec/dispatch.md#13-測試) |
| 審核閘門 | `claude-plugin/tests/run-gate-tests.sh`（以 opencode 內建的 Bun 執行 `gate.test.js`） | 真 opencode、真審核者 | [gate.md §10](spec/gate.md#10-測試) |

plugin 的測試 T1–T33 分在 dispatch.md 與 gate.md，在 opencode v2.5.1、Claude Code 2.1.346 全部通過。每次修改 plugin 都重跑兩套自動測試；升級 opencode 或 Claude Code 後，連同真 opencode、真審核者與 SDK session 的測試一起重跑。

## 9. 跨元件的限制

| 項目 | 說明 | 處理方式 |
|---|---|---|
| 單點故障 | 這台機器、家用網路或電力出問題，服務就中斷，派工也無法使用 | 不處理 |
