# 網路（network）

總覽與其他部分見 [SPEC.md](../SPEC.md)。

## 1. 範圍

從使用者電腦連到伺服器上 basalt 的整條路徑：伺服器上的 cloudflared Tunnel、Cloudflare Access 與 Tunnel 的設定，以及使用者電腦上的 `basalt-connect`。basalt 服務本身與 API key 見 [provider.md](provider.md)。

## 2. cloudflared Tunnel（伺服器）

- cloudflared：`/usr/local/bin/cloudflared` 2026.12.0。
- 具名 Tunnel `basalt`（ID `783d5f07-01f6-4375-9ae9-1a7bb58536a0`）。憑證在 `~/.cloudflared/783d5f07-01f6-4375-9ae9-1a7bb58536a0.json`（權限 400），不在 repo 裡。
- 設定檔 `server/cloudflared.yml`：

  ```yaml
  tunnel: 783d5f07-01f6-4375-9ae9-1a7bb58536a0
  credentials-file: /home/user/.cloudflared/783d5f07-01f6-4375-9ae9-1a7bb58536a0.json
  ingress:
    - hostname: basalt.ponygames.net
      service: tcp://127.0.0.1:8080
    - service: http_status:404
  ```

- TCP 模式：client 用 `cloudflared access tcp` 連進來，basalt 收到的 Host 是 `127.0.0.1:8080`，不需要 `allowed-host`。
- systemd user unit 範本 `server/cloudflared.service`，由 `server/install.sh` 安裝成 `basalt-worker-cloudflared.service`（安裝步驟見 [provider.md §4](provider.md#4-伺服器安裝serverinstallsh)）：`ExecStart=/usr/local/bin/cloudflared --no-autoupdate tunnel --config <repo>/server/cloudflared.yml run`，`Restart=on-failure`、`RestartSec=5`，排在 `basalt-worker-basalt.service` 之後啟動。

## 3. Cloudflare 設定

以下是 Cloudflare 後台目前的設定。

| 項目 | 設定 |
|---|---|
| 網域 | `ponygames.net`，DNS 託管在 Cloudflare；有萬用字元 DNS |
| Zero Trust team domain | `ponygames.cloudflareaccess.com` |
| 服務主機名 | `basalt.ponygames.net`：CNAME 指到 Tunnel `basalt`，比萬用字元 DNS 優先 |
| Access 應用程式 `basalt` | Self-hosted，網域 `basalt.ponygames.net`；應用程式工作階段 1 個月；接受所有可用的識別提供者（Google、One-time PIN） |
| 原則 `basalt-owner-only` | Allow，Include 只有使用者本人的 Google 帳號 email；原則工作階段 1 個月 |
| 識別提供者 `Google` | Google Cloud 專案 `basalt-access`（外部、測試模式，測試使用者只有本人）的 OAuth 用戶端 `cloudflare-access`（網頁應用程式，回呼 `https://ponygames.cloudflareaccess.com/cdn-cgi/access/callback`）；PKCE 關 |
| 全域工作階段 | 1 個月（整個 Zero Trust 帳戶的設定） |
| 萬用字元應用程式 `*` | 不屬於本專案，涵蓋 `*.ponygames.net` 的其他子網域；只有 One-time PIN，Allow 只有本人，原則工作階段 1 週。`basalt` 應用程式比它精確，所以 `basalt.ponygames.net` 套用 `basalt` 應用程式 |
| 其他 Tunnel | `home`，跑在另一台裝置，服務 `ponygames.net` 與其他子網域，與本專案無關 |

Access 權杖的有效期跟著那次 Google 登入的工作階段走，約 30 天。Access 沒有 refresh token，到期一定要重新在瀏覽器登入；瀏覽器的 Access 工作階段還在時重新登入，只會出現「Approve」頁，拿到的新權杖與舊的同時到期，不會延長。

把 email 從允許清單移除後，該帳號下次登入會被拒絕；已發出的權杖要到期才失效，要立刻停用就在 Zero Trust 後台撤銷 session。

## 4. basalt-connect（client）

### 4.1 形式

- Go 寫的單一執行檔，原始碼在 `client/`（module `basalt-worker/basalt-connect`，`go 1.24`），只用標準函式庫。
- 呼叫外部的 `cloudflared` 做登入與轉送，不內建 cloudflared 的程式碼。
- 不含任何密碼、權杖或 API key。Access 權杖由使用者自己的 Google 登入取得，由 cloudflared 存在使用者的 `~/.cloudflared/`。

發給使用者的內容（`client/dist/`）：6 個執行檔、`opencode.example.json`、`README.md`、`SHA256SUMS`。

### 4.2 指令

```
basalt-connect [flags]          需要時先登入，再在前景轉送（Ctrl+C 結束）
basalt-connect login  [flags]   只登入；--force 即使權杖仍有效也重新登入
basalt-connect start  [flags]   在背景啟動轉送後返回
basalt-connect ensure [flags]   需要時在背景啟動；永遠不開瀏覽器
basalt-connect stop             結束背景轉送
basalt-connect status [flags]   權杖期限、轉送、伺服器狀態
basalt-connect logout [flags]   結束轉送並刪除本機的 Access 權杖
basalt-connect version          basalt-connect 與 cloudflared 的版本
basalt-connect help
```

| 參數 | 環境變數 | 預設（編譯時可改） |
|---|---|---|
| `--host NAME` | `BASALT_HOST` | `basalt.ponygames.net` |
| `--port N` | `BASALT_PORT` | `18080` |

優先順序：參數 > 環境變數 > 編譯時的預設值。主機名與 port 會驗證格式。監聽位址固定 `127.0.0.1`，沒有參數能改：這個 port 是已登入的通道。

| 結束碼 | 意思 |
|---|---|
| 0 | 成功 |
| 1 | 錯誤 |
| 2 | 需要登入 |
| 3 | port 被佔用，或另一個轉送在跑 |
| 4 | 找不到 cloudflared |
| 64 | 參數錯誤 |

### 4.3 行為

**cloudflared**：先找 PATH，再找 `basalt-connect` 所在的資料夾。找不到就印出該平台的安裝方式，結束碼 4，不自動下載。版本年份早於 2025 時只警告。

**權杖**：讀 `~/.cloudflared/<host>-<aud>-token`（JWT）的 `exp`、`iss`、`email`，有多個時取最晚到期的；不驗簽章、不連網。剩不到 1 分鐘就視為過期。剩不到 3 天時，前景、`start`、`ensure` 會提醒到期日。

**登入**（`login`，以及前景模式發現沒有有效權杖時）：先刪掉這個主機的舊 app 權杖（不刪的話 cloudflared 會直接交回舊的），再執行 `cloudflared access login https://<host>` 開瀏覽器。`login` 在權杖還剩 3 天以上、又沒有 `--force` 時只印出目前的登入資訊。

**前景模式**：同一個 port 已有背景轉送在跑，就印出提示後結束。否則必要時先登入，檢查 port 沒被佔用，執行 `cloudflared access tcp --hostname <host> --url 127.0.0.1:<port>`，等 port 開始接受連線（最多 8 秒），印出 base URL。收到 Ctrl+C、SIGTERM、SIGHUP（Windows 為 Ctrl+C 與 SIGTERM）時結束 cloudflared，5 秒內沒結束就強制終止。Linux 另外設 parent-death signal，basalt-connect 被強制終止時 cloudflared 也會結束。

**背景模式**（`start`、`ensure`）：

- 狀態檔 `<使用者快取資料夾>/basalt-connect/forwarder.json`（pid、host、port、啟動時間、log 路徑），log 在同一個資料夾的 `forwarder.log`。快取資料夾：Linux `~/.cache`、macOS `~/Library/Caches`、Windows `%LocalAppData%`。
- 狀態檔裡的 PID 不存在，或（Linux）那個 PID 已不是 cloudflared，就當作沒在跑並刪掉狀態檔。
- 已有同 host、同 port 的轉送在聽：權杖有效就直接成功；權杖過期回傳 2。另一個 host 或 port 的轉送在聽：回傳 3。PID 還在但 port 沒在聽：Linux 上結束它再重開，其他平台只清掉狀態檔。
- 權杖無效時回傳 2，並印出「請執行 `basalt-connect login`」；`ensure` 永遠不開瀏覽器、不等待使用者。
- cloudflared 在自己的 session（Windows：獨立 process group、無主控台）執行，關掉啟動它的終端機也不會停。
- 同時只會有一個背景轉送。

**`stop` / `logout`**：送 SIGTERM（Windows 直接終止），5 秒內沒結束就強制終止，刪掉狀態檔。`logout` 另外刪掉這個主機的 app 權杖、對應的 `.url` 檔，以及權杖 `iss` 指到的 `<team>-org-token`；Tunnel 憑證（`<uuid>.json`、`cert.pem`）不動。

**`status`**：印出 basalt-connect 版本與平台、主機、cloudflared 路徑與版本、登入狀態（email、到期時間）、背景轉送狀態與 log 路徑，以及經轉送查詢 basalt `/health` 的結果（不需要 API key）：model 是否已載入或載入進度。

### 4.4 平台與建置

| 平台 | 架構 | 執行檔 |
|---|---|---|
| Windows | x64 / ARM64 | `basalt-connect-windows-amd64.exe` / `basalt-connect-windows-arm64.exe` |
| macOS | Apple Silicon / Intel | `basalt-connect-darwin-arm64` / `basalt-connect-darwin-amd64` |
| Linux | x64 / arm64 | `basalt-connect-linux-amd64` / `basalt-connect-linux-arm64` |

Windows ARM64 沒有原生的 cloudflared，要用 x64 版在模擬下跑。

`client/build.sh`：執行 `go vet` 與 `go test`，再以 `CGO_ENABLED=0`、`-trimpath` 交叉編譯 6 個平台到 `client/dist/`。版本號取自 `git describe`（可用 `VERSION` 覆寫），主機名與 port 可用 `BASALT_HOST`、`BASALT_PORT` 在建置時改。最後複製 `opencode.example.json`、`README.md`，並產生 `SHA256SUMS`。這台機器用 Go 1.26.8 建置。

執行檔沒有程式碼簽章：macOS 第一次要用 `xattr -d com.apple.quarantine` 或右鍵「打開」，Windows SmartScreen 要按「仍要執行」。這兩點寫在 `client/README.md`。

client 端需求：被允許的 Google 帳號（不需要 Cloudflare 帳號）、cloudflared、瀏覽器（登入用）、能連出 443 到 `basalt.ponygames.net` 與 `ponygames.cloudflareaccess.com`、本機 port 18080 沒被佔用（可改）。

## 5. 驗收

| # | 條件 | 狀態 |
|---|---|---|
| NW-1 | 從外網直接打 `https://basalt.ponygames.net`（沒有 Access 憑證）被 Cloudflare 擋下 | 通過 |
| NW-2 | client 執行 `basalt-connect`，Google 登入後，透過 `127.0.0.1:18080` 能列出模型 | Linux 通過 |
| NW-3 | 不在允許清單的 Google 帳號登入會被拒絕 | 未測 |
| NW-4 | 刪除 client 的 Access 權杖後重跑 `basalt-connect`，再次要求登入 | Linux 通過 |
| NW-5 | client 的本機 port 只聽 `127.0.0.1` | Linux 通過 |
| NW-6 | client 原始碼與 `client/dist/` 裡沒有任何密碼、權杖或 API key | 通過 |
| NW-7 | `client/build.sh` 產出 6 個執行檔與 `SHA256SUMS`；在 Linux x64、Windows x64、macOS 各跑過 NW-2、NW-4 | 建置通過；只在 Linux 跑過 |
| NW-8 | 在 Windows 的 cmd 或 PowerShell、macOS／Linux 的終端機中，執行檔放進 PATH 後從任意資料夾都能執行 | Linux 通過 |
| NW-9 | Ctrl+C 結束 `basalt-connect` 後，沒有殘留的 `cloudflared` 程序 | Linux 通過 |
| NW-10 | `start` 後立刻返回且轉送可用；`stop` 後沒有殘留程序；連續兩次 `start` 只會有一個背景轉送 | Linux 通過 |
| NW-11 | 權杖過期時，`ensure` 在 5 秒內回傳非零結束碼，不開瀏覽器 | Linux 通過 |

單元測試：`client/main_test.go`（`go test`，`build.sh` 會先跑）。

## 6. 限制

| 項目 | 說明 | 處理方式 |
|---|---|---|
| Cloudflare 100 秒逾時 | 超過 100 秒沒回傳資料會回 524 | opencode 走串流，影響小 |
| 登入過期 | Access 沒有 refresh token，約每月要在瀏覽器登入一次 | 剩 3 天時提醒；前景模式過期時自動開瀏覽器 |
| 執行檔未簽章 | macOS Gatekeeper、Windows SmartScreen 第一次會擋 | client README 寫明解除方式 |
| 依賴外部 cloudflared | 使用者要自己裝，版本不一 | 找不到時印出該平台的安裝方式；太舊時警告 |
| Windows ARM64 | cloudflared 沒有原生版 | 用 x64 版在模擬下跑，未實測 |

## 7. 設計決定

| 項目 | 決定 | 理由 |
|---|---|---|
| 對外連線 | Cloudflare Tunnel + Access，只允許使用者本人的 Google 帳號 | 不開 port、不暴露 IP |
| Access 工作階段 | 應用程式、原則、全域都設 1 個月 | Access 沒有 refresh token，越長越少登入 |
| client 形式 | Go 單一執行檔，呼叫外部 cloudflared，支援 Windows／macOS／Linux | 不依賴 shell；cloudflared 內部程式碼沒有穩定介面 |
| client 憑證 | 不放任何憑證；Access 權杖由使用者自己登入取得 | 外洩風險；分得出是誰在用 |
| 沒採用：把 JWT 寫進 opencode 設定 | — | 權杖會過期，每次都要改設定 |
| 沒採用：Access 服務權杖 | — | 等於把密鑰植入 client；保留給之後的無人值守程式 |

## 8. 已知問題與待辦

1. Access 應用程式 `basalt` 仍接受 One-time PIN；要不要只留 Google 待決定（只留 Google 的話，Google 出問題時沒有備用登入）。
2. client 只在 Linux 實測過；Windows、macOS 要找實機測（NW-2、NW-4、NW-7、NW-8），Windows ARM64 的 cloudflared 模擬也沒測過。
3. NW-3 還沒測。

之後可以做的：

- 服務權杖給無人值守的程式使用
- `basalt-connect` 內建 cloudflared 的 Access 連線功能，不再依賴外部 cloudflared
- client 執行檔程式碼簽章（Apple Developer ID、Windows Authenticode）
- GitHub Actions 自動建置與發佈
