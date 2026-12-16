# 維運與環境

這份文件記錄環境的現況：硬體、版本、伺服器服務、Cloudflare 後台設定、建置與安裝，以及驗證紀錄。它不是規格，規格見 [SPEC.md](../SPEC.md)。環境改變時直接更新這份文件。

## 1. 硬體與版本

| 項目 | 值 |
|---|---|
| GPU | RTX 5070 Ti 16 GB（sm_120），驅動 620.73.04 |
| RAM | 30 GiB |
| CUDA / 編譯器 | CUDA 13.5、GCC 15.2、CMake 4.2.3、Ninja 1.13.2 |
| basalt | 子模組 `basalt/`（https://github.com/jesdga95/basalt.git），commit `488350d31`（`v0.7.3-75-g488350d31`），以 `-DBASALT_MODELS=qwen4exp` 編譯，執行檔 `basalt/bin/basalt` |
| 模型 | `models/Qwen4-35B-A3B-NVFP4.basalt`（32.02 GiB，不進 git） |
| cloudflared（伺服器） | `/usr/local/bin/cloudflared` 2026.12.0 |
| Go | 1.26.8（建置 `basalt-connect`） |
| plugin `basalt` | 0.4.1 |
| opencode | v2.5.1 |
| Claude Code | 2.1.346 |

## 2. 伺服器服務

兩個 systemd user 服務，範本在 `server/`，由 `server/install.sh` 安裝：

| 服務 | 範本 | 內容 |
|---|---|---|
| `basalt-worker-basalt` | `server/basalt.service` | `basalt serve <模型> --kv nvfp4 --max-context 98304 --max-running 4 --ple-io direct --api-key-file <repo>/secrets/basalt-api-key`；工作目錄 `basalt/`，PATH 含 `/usr/local/cuda/bin`；`Restart=on-failure`、`RestartSec=10`、`TimeoutStartSec=300`、`TimeoutStopSec=60`、`KillMode=mixed` |
| `basalt-worker-cloudflared` | `server/cloudflared.service` | `cloudflared --no-autoupdate tunnel --config <repo>/server/cloudflared.yml run`；`Restart=on-failure`、`RestartSec=5`；排在 basalt 之後啟動 |

`server/install.sh`：

1. 檢查這些檔案存在，缺一個就停：`basalt/bin/basalt`、模型檔、`secrets/basalt-api-key`、`basalt/.venv/bin/python`、`/usr/local/bin/cloudflared`、`server/cloudflared.yml`。
2. 把範本的 `@REPO@` 換成 repo 路徑，寫到 `~/.config/systemd/user/basalt-worker-basalt.service`、`basalt-worker-cloudflared.service`，並把 cloudflared unit 的 `After=` 改指向 `basalt-worker-basalt.service`。
3. `systemctl --user daemon-reload`，啟用兩個服務。
4. 使用者沒開 linger 時執行 `loginctl enable-linger`，讓開機不登入也會啟動。
5. 沒有 `--no-start` 時，重啟兩個服務。

日常操作：

- log：`journalctl --user -u basalt-worker-basalt`、`journalctl --user -u basalt-worker-cloudflared`
- basalt 啟動到可用約 60–90 秒。
- 這台機器保留桌面。basalt 運作時可用 RAM 最少只剩約 3.2 GiB，GPU 也被桌面佔約 1.5 GiB，所以 basalt 運作時不要開吃記憶體的程式。不夠時可試 `--resident-budget-gib`。
- Tunnel 憑證在 `~/.cloudflared/783d5f07-01f6-4375-9ae9-1a7bb58536a0.json`（權限 400），不在 repo 裡。

## 3. 效能

實測（`bench-runs/run1/`，不進 git）：

| 項目 | 數值 |
|---|---|
| 對話 / 長文 / 結構化輸出生成 | 309 / 261 / 747 tok/s |
| 讀提示 64K / 128K | 18,834 / 18,421 tok/s |
| VRAM | 專家快取 10.0 GiB，最高用量 15.2 GiB |
| 系統 RAM | 最高總用量 27.3 GiB（含桌面約 5.7 GiB），沒用到 swap；basalt 把全部專家鎖一份在 RAM，約 17 GiB |

## 4. Cloudflare 後台設定

| 項目 | 設定 |
|---|---|
| 網域 | `ponygames.net`，DNS 託管在 Cloudflare；有萬用字元 DNS |
| Zero Trust team domain | `ponygames.cloudflareaccess.com` |
| Tunnel | 具名 Tunnel `basalt`，ID `783d5f07-01f6-4375-9ae9-1a7bb58536a0` |
| 服務主機名 | `basalt.ponygames.net`：CNAME 指到 Tunnel `basalt`，比萬用字元 DNS 優先 |
| Access 應用程式 `basalt` | Self-hosted，網域 `basalt.ponygames.net`；應用程式工作階段 1 個月；接受所有可用的識別提供者（Google、One-time PIN） |
| 原則 `basalt-owner-only` | Allow，Include 只有使用者本人的 Google 帳號 email；原則工作階段 1 個月 |
| 識別提供者 `Google` | Google Cloud 專案 `basalt-access`（外部、測試模式，測試使用者只有本人）的 OAuth 用戶端 `cloudflare-access`（網頁應用程式，回呼 `https://ponygames.cloudflareaccess.com/cdn-cgi/access/callback`）；PKCE 關 |
| 全域工作階段 | 1 個月（整個 Zero Trust 帳戶的設定） |
| 萬用字元應用程式 `*` | 不屬於本專案，涵蓋 `*.ponygames.net` 的其他子網域；只有 One-time PIN，Allow 只有本人，原則工作階段 1 週。`basalt` 應用程式比它精確，所以 `basalt.ponygames.net` 套用 `basalt` 應用程式 |
| 其他 Tunnel | `home`，跑在另一台裝置，服務 `ponygames.net` 與其他子網域，與本專案無關 |

撤銷存取：把 email 從原則移除後，該帳號下次登入會被拒絕；已發出的權杖要到期才失效，要立刻停用就在 Zero Trust 後台撤銷 session。

## 5. 建置與發佈 `basalt-connect`

`client/build.sh`：

- 先執行 `go vet` 與 `go test`。
- 以 `CGO_ENABLED=0`、`-trimpath` 交叉編譯 6 個平台到 `client/dist/basalt-connect-<os>-<arch>[.exe]`：windows/amd64、windows/arm64、darwin/arm64、darwin/amd64、linux/amd64、linux/arm64。
- 版本號取自 `git describe`（可用 `VERSION` 覆寫）；預設主機名與 port 可用 `BASALT_HOST`、`BASALT_PORT` 在建置時改。
- 複製 `opencode.example.json`、`README.md`，產生 `SHA256SUMS`。

執行檔沒有程式碼簽章：macOS 第一次要用 `xattr -d com.apple.quarantine` 或右鍵「打開」，Windows SmartScreen 要按「仍要執行」。給使用者的安裝說明在 `client/README.md`。

## 6. 安裝 plugin

- 這個 repo 是 plugin marketplace（`.claude-plugin/marketplace.json`，名稱 `basalt-worker`，plugin 來源 `./claude-plugin`）。
- 桌面 app 的 Plugins 介面加入這個資料夾的 marketplace，或 `claude plugin marketplace add <repo>` 加上 `claude plugin install basalt@basalt-worker`。
- 來源是本機資料夾，修改在下一個 session（或 `/reload-plugins`）生效。
- 這台機器的 `~/.config/opencode/opencode.json` 與 `client/opencode.example.json` 相同，只是 `apiKey` 直接指到 `{file:<repo>/secrets/basalt-api-key}`。沒有 `~/.config/basalt/gate.json`，閘門用預設設定。

## 7. 驗證紀錄

| 驗收條件 | 結果 |
|---|---|
| provider PR-1–PR-3 | 通過 |
| provider PR-4 | 未測 |
| network NW-1、NW-6 | 通過 |
| network NW-2、NW-4、NW-5、NW-8–NW-11 | Linux 通過；Windows、macOS 未測 |
| network NW-7 | 建置通過；只在 Linux 實際執行過 |
| network NW-3 | 未測 |
| plugin T1–T41 | 全部通過（opencode v2.5.1、Claude Code 2.1.346） |

自動測試：

| 測試 | 指令 |
|---|---|
| client 單元測試 | `cd client && go test ./...`（`build.sh` 會先跑） |
| 閘門 | `claude-plugin/tests/run-gate-tests.sh`（以 opencode 內建的 Bun 執行 `gate.test.js`） |
| 派工 | `claude-plugin/tests/dispatch-test.sh [名稱…]`（假 opencode、假審核者、假 basalt-connect） |
| Claude Code session | `claude-plugin/tests/sdk-session.py`（驅動 SDK 模式的 session，桌面 app 用的模式） |

每次修改 plugin 都重跑閘門與派工測試；升級 opencode 或 Claude Code 後，連同真 opencode、真審核者與 SDK session 的測試一起重跑。
