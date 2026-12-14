# basalt-worker 規格（v0.6）

> v0.6：新增第二階段：Claude Code plugin 派工給 opencode（§5.9）；`basalt-connect` 加背景常駐與 `ensure`（§5.4）。
> v0.5：決定事項全部定案：只允許一個 Google 帳號、登入期限拉到最長、`--max-running 1`、保留 API key（§10）。
> v0.4：client 端改為 Go 編譯的單一執行檔，支援 Windows / macOS / Linux（§5.1、§5.4、§5.7、§5.8）。
> v0.3：網域定為 `ponygames.net`，服務主機名 `basalt.ponygames.net`；記錄網域現況（§4.1）；確定保留桌面（§3.4）。
> v0.2：補上 client 端 Access 憑證的取得與使用流程（§5.2–§5.4），並記錄沒採用的做法。

> 狀態：決定事項已定案（§10），剩 §10 末一項待確認。

## 1. 目標

在這台機器上以 basalt 提供 Qwen4-35B-A3B 推理服務，讓遠端的 opencode 透過 Cloudflare Tunnel 安全連線使用；最終由 Claude Code 把工作派給 opencode，用這個模型執行。

- 使用者用自己的 Google 帳號，經 Cloudflare Access 驗證後才能連線。
- 這台機器不開任何對外 port，也不暴露家用 IP。
- 服務開機自動啟動、異常自動重啟。

### 分階段

| 階段 | 內容 | 章節 |
|---|---|---|
| 第一階段 | 伺服器端（basalt、cloudflared、systemd）＋ client 端 `basalt-connect`；opencode 能直接使用這個模型 | §3、§4、§5.1–§5.8 |
| 第二階段 | Claude Code plugin：自動維持連線，並讓 Claude Code 能把工作派給 opencode | §5.9 |

第二階段建立在第一階段之上，第一階段驗收通過後才開始。

### 不在這次範圍內

- 多台 GPU、多模型切換、負載平衡
- 計費、用量配額、使用者管理介面
- 給無人值守程式用的服務權杖（之後需要時再加，見 §9）
- 修改 basalt 原始碼（只當子模組使用，固定在某個版本）

## 2. 架構

```
┌──────────── Client（使用者電腦）────────────┐
│ opencode                                    │
│   └─► http://127.0.0.1:<LOCAL_PORT>/v1      │
│ basalt-connect（本專案提供的 client 包）    │
│   └─ cloudflared access tcp                 │
│        帶 Access 憑證（Google 登入取得）    │
└───────────────────┬─────────────────────────┘
                    │ HTTPS / WebSocket
                    ▼
        Cloudflare Access（檢查 Google 帳號是否在允許清單）
                    │
                    ▼ Cloudflare Tunnel（由伺服器主動連出）
┌──────────── Server（這台機器）──────────────┐
│ cloudflared（systemd）                      │
│   └─► tcp://127.0.0.1:8080                  │
│ basalt serve（systemd）                     │
│   └─ 只聽 127.0.0.1:8080，要求 API key      │
└─────────────────────────────────────────────┘
```

### 安全層次

| 層 | 機制 | 擋下什麼 |
|---|---|---|
| 1 | Cloudflare Access + Google 登入 | 不在允許清單的人，請求到不了這台機器 |
| 2 | Tunnel，不開對外 port | 掃 port、直接打 IP |
| 3 | basalt 只聽 `127.0.0.1` | 區網內其他裝置 |
| 4 | basalt `--api-key-file`（已定保留） | Access 設定出錯、或 client 本機轉送 port 被其他程式使用時的最後防線 |

## 3. 伺服器端

### 3.1 硬體與已驗證的設定

| 項目 | 值 |
|---|---|
| GPU | RTX 5070 Ti 16 GB（sm_120），驅動 620.73.04 |
| RAM | 30 GiB |
| CUDA / 編譯器 | CUDA 13.5、GCC 15.2、CMake 4.2.3、Ninja 1.13.2 |
| basalt | v0.7.3（子模組 commit `488350d31`），`-DBASALT_MODELS=qwen4exp` |
| 模型 | `models/Qwen4-35B-A3B-NVFP4.basalt`（32.02 GiB） |

### 3.2 basalt 服務

啟動參數（以 2026-12-11 的實測為基準）：

```
bin/basalt serve <repo>/models/Qwen4-35B-A3B-NVFP4.basalt \
  --kv nvfp4 \
  --max-context 262144 \
  --ple-io direct \
  --api-key-file <repo>/secrets/basalt-api-key
```

- 監聽：`127.0.0.1:8080`（預設值，不改）
- `--max-running`：**已定：1（預設）**，一次處理一個請求。basalt 對這個模型其實支援到 64 個同時請求，但每多一個都要多佔記憶體，以這台的 RAM 先不開（§8）
- systemd unit：`server/basalt.service`，安裝為 user 服務 `basalt-worker-basalt`
  - 以目前使用者身分執行，不用 root；log 用 `journalctl --user -u basalt-worker-basalt`
  - `Restart=on-failure`
  - 開機自動啟動
- API key：
  - 隨機產生，存在 `secrets/basalt-api-key`，權限 `600`
  - `secrets/` 加進 `.gitignore`

實測的效能與記憶體（`bench-runs/run1/`）：

| 項目 | 數值 |
|---|---|
| 對話 / 長文 / 結構化輸出生成 | 309 / 261 / 747 tok/s |
| 讀提示 64K / 128K | 18,834 / 18,421 tok/s |
| 啟動時間 | 約 90 秒 |
| VRAM | 專家快取 10.0 GiB，最高用量 15.2 GiB |
| 系統 RAM | 最高總用量 27.3 GiB（含桌面約 5.7 GiB），沒用到 swap |

### 3.3 cloudflared（伺服器端）

- 使用具名 tunnel（named tunnel），裝成 systemd 服務（`cloudflared.service`）
- ingress 設定：

  ```yaml
  ingress:
    - hostname: basalt.ponygames.net
      service: tcp://127.0.0.1:8080
    - service: http_status:404
  ```

- 用 TCP 模式：basalt 收到的 Host 是 `127.0.0.1:8080`，不需要設 `allowed-host`

### 3.4 機器運作方式

**已定：保留桌面。**

- 實測開著桌面時，basalt 運作中最少只剩約 3.2 GiB 可用 RAM，GPU 也被桌面佔掉約 1.5 GiB
- 因此這台在 basalt 運作時，不要再開吃記憶體的程式（瀏覽器多分頁、遊戲、其他 GPU 程式）
- basalt 的 RAM 保留量維持預設 2 GiB（`--ram-reserve-mib 2048`）：記憶體低於它時，basalt 會先把對話暫存到磁碟或丟掉，而不是讓整台機器卡住
- 若實際使用常碰到記憶體不足，再試 `--resident-budget-gib` 限制 basalt 鎖住的專家量（§8）

## 4. Cloudflare 設定（由你在後台操作）

### 4.1 網域現況（2026-12-12 從外部查到的）

| 項目 | 結果 |
|---|---|
| 網域 | `ponygames.net`，DNS 已託管在 Cloudflare（`aryanna` / `thaddeus.ns.cloudflare.com`） |
| 萬用字元 DNS | 有。任何子網域（包括不存在的）都解析到 Cloudflare 代理 IP |
| 萬用字元 Access | 有。`basalt.`、`llm.` 和隨便打的子網域都被導到同一個 Access 登入頁（同一個應用程式 AUD） |
| Zero Trust team domain | `ponygames.cloudflareaccess.com` |
| 萬用字元 Access 的登入方式 | 後台確認：識別提供者只有 One-time PIN（寄 email 驗證碼）。**Google 登入方式要新增**（§4.2 第 2 步） |
| 萬用字元 Access 允許誰 | 後台確認：應用程式 `*`（目的地 `*.ponygames.net`），套用可重複使用原則「Allow」：Include 只有 `使用者本人的 Google 帳號`；原則工作階段 1 週（覆寫應用程式的 24 小時） |
| 全域工作階段 | 原為「與應用程式工作階段相同」，2026-12-12 改成 1 month（見 §4.2） |
| 既有 Tunnel | `home`：健康，cloudflared 2026.10.7，**跑在另一台裝置**（linux_arm64、Docker），路由 `ponygames.net`、`newsletter.ponygames.net`、`*.ponygames.net`。這台機器沒有裝 cloudflared |

影響：

- Zero Trust 已經啟用，不用從頭開
- `basalt.ponygames.net` 目前被一個萬用字元 Access 應用程式（推測是 `*.ponygames.net`）涵蓋，套用的是它的政策和登入方式
- 建 tunnel 路由時，Cloudflare 會新增 `basalt` 的 CNAME 記錄，比萬用字元 DNS 優先，不衝突
- 建議為 `basalt.ponygames.net` 另建專屬的 Access 應用程式（第 3 步）。Cloudflare 會套用最精確符合的應用程式，這樣這個服務的允許名單和 Session Duration 可以獨立設定，不影響其他子網域 **【待確認：萬用字元應用程式現在用什麼登入方式、允許誰】**

### 4.2 進度

| 項目 | 狀態 |
|---|---|
| `basalt.ponygames.net` 專屬 Access 應用程式（名稱 `basalt`） | ✅ 2026-12-12 建立；外部驗證 AUD 已和萬用字元應用程式不同 |
| 專屬原則 `basalt-owner-only` | ✅ Allow，Include 只有 `使用者本人的 Google 帳號`，原則工作階段 1 個月；應用程式工作階段也設 1 個月 |
| 登入方式 | 應用程式設「接受所有可用的識別提供者」：登入頁現在有 Google 和 One-time PIN 兩種。是否關掉 One-time PIN 待決定（關掉的話 Google 出問題時沒有備用登入）|
| Google 識別提供者 | ✅ 2026-12-12：Google Cloud 專案 `basalt-access`（外部、測試模式，測試使用者只有本人），OAuth 用戶端 `cloudflare-access`（網頁應用程式，回呼 `https://ponygames.cloudflareaccess.com/cdn-cgi/access/callback`）；Cloudflare 識別提供者 `Google`，PKCE 關。實測：用 Google 登入取得的權杖 `get-identity` 顯示 `idp.type=google`、email 正確，有效期約 30 天，經 Tunnel 呼叫 basalt 正常 |
| 全域工作階段 | ✅ 2026-12-12：從「與應用程式工作階段相同」改成 **1 month**（選單內建的最長選項；另有「自訂持續時間」沒用）。這是整個 Zero Trust 帳戶的設定，萬用字元應用程式也受影響：它的原則工作階段仍是 1 週，所以權杖還是每週過期，但重新登入時若全域工作階段還在，可能不用再選帳號 |
| Tunnel | ✅ `basalt`（ID `783d5f07-01f6-4375-9ae9-1a7bb58536a0`），本機用 `cloudflared tunnel login` 授權；DNS CNAME `basalt.ponygames.net` → 此 Tunnel；設定檔 `server/cloudflared.yml`（TCP 模式，已驗證規則） |
| 伺服器端服務 | ✅ 2026-12-12：systemd **user** 服務 `basalt-worker-basalt`、`basalt-worker-cloudflared`（`server/install.sh` 安裝，已開 linger 以便開機不登入也啟動）。basalt 約 60 秒載入完成；Tunnel 4 條連線 |
| 本機驗證 | ✅ 不帶 key / 錯 key → 401；帶 key → `/v1/models` 列出 `Qwen4-35B-A3B`（context 262144）、聊天正常；只聽 `127.0.0.1:8080`；外網無 Access 憑證 → 302 到 Access 登入（驗收第 1–3 條）|
| 端到端驗證（經 Tunnel） | ✅ 2026-12-12：在本機用 `cloudflared access login`（email 驗證碼）取得權杖，`cloudflared access tcp` 轉到 `127.0.0.1:18080`：不帶 key → 401；帶 key → 列出模型；串流聊天正常（約 2.6 秒回完 200 token 內的回答）。確認 §5.3 的流程與 TCP 模式可行 |
| client `basalt-connect` | ✅ 2026-12-12 v0.1.0-dev：`client/` 實作完成，`build.sh` 產出 6 平台執行檔 + `SHA256SUMS`。Linux x64 實測：start / 重複 start / ensure / stop / 前景 Ctrl+C / 前景被 SIGKILL / port 佔用 / logout / login 全部符合 §5.4；驗收第 4、8、9、13、14、15 條在 Linux 通過。Windows、macOS 尚未實機測（驗收第 11、12 條）|

後台可選的工作階段長度：15 分鐘到 1 個月，另有「自訂時長」（上限未確認）。

### 4.3 設定步驟

1. 主機名：`basalt.ponygames.net`
2. Zero Trust → Settings → Authentication：確認已有 Google 登入方式，沒有就新增（要在 Google Cloud 建 OAuth 用戶端）
3. Zero Trust → Access → Applications：新增 Self-hosted 應用程式
   - Application domain：`basalt.ponygames.net`
   - Policy：Allow，Include → Emails：`使用者本人的 Google 帳號`（只有這一個，已確認）
   - 登入方式只勾 Google，關掉其他方式（例如 One-time PIN），避免繞過 Google 登入
   - Session Duration：設成可選的最長值（預計為 1 個月，以後台實際選項為準）
4. Zero Trust → Settings → Authentication → Global session timeout：同樣設成最長，見 §5.3「延長登入期限」
5. Zero Trust → Networks → Tunnels：建立 tunnel，把 token 或憑證交給伺服器端安裝

## 5. Client 端（basalt-connect）

### 5.1 形式與內容

**已定：用 Go 寫，編譯成各平台的單一執行檔。**

- 使用者把執行檔放進 PATH，在任何終端機直接執行 `basalt-connect`，不依賴 bash、PowerShell 或 `curl`
- 一套程式碼涵蓋三個平台，不用維護兩套腳本；也避開 Windows PowerShell 執行原則擋腳本的問題
- 第一版**呼叫外部的 `cloudflared`**，不把 cloudflared 的程式碼內建進來（那是它的內部程式碼、沒有穩定介面，跟著更新的成本高；見 §9）

發給使用者的內容：

| 檔案 | 用途 |
|---|---|
| `basalt-connect`（Windows 為 `basalt-connect.exe`） | 對應平台與架構的執行檔 |
| `opencode.example.json` | opencode provider 設定範例 |
| `README.md` | 安裝與使用說明（含各平台安裝 cloudflared 的方式） |

### 5.2 原則：client 包裡不放任何憑證

- 發給使用者的只有執行檔、`basalt.ponygames.net` 和設定範例，**沒有任何密碼、權杖或服務權杖**
- Access 憑證由使用者第一次執行時用自己的 Google 帳號登入取得，只存在他自己的電腦上
- opencode 不處理 Access：它只對本機 `http://127.0.0.1:<LOCAL_PORT>/v1` 發一般的 HTTP 請求，驗證全部交給 client 上的 `cloudflared`

### 5.3 憑證流程

**登入（第一次，或憑證過期時）**

```
basalt-connect
  └─ cloudflared access login https://basalt.ponygames.net
       1. 開瀏覽器到 Cloudflare Access 登入頁
       2. 使用者用 Google 帳號登入
       3. Access 檢查 email 是否在允許清單（§4 第 3 步）
       4. 通過 → 發一個有期限的權杖（JWT）
       5. cloudflared 存到使用者家目錄的 ~/.cloudflared/
```

**連線（每次使用）**

```
basalt-connect
  └─ cloudflared access tcp --hostname basalt.ponygames.net --url 127.0.0.1:<LOCAL_PORT>
       1. 在 client 本機聽 <LOCAL_PORT>
       2. opencode 連進來 → cloudflared 連到 basalt.ponygames.net，標頭帶上權杖（cf-access-token）
       3. Access 驗證權杖 → 經 Tunnel 轉到伺服器的 127.0.0.1:8080（basalt）
```

**過期與撤銷**

- 權杖有效期 = Access 應用程式的 Session Duration（§4.2 第 3 步）
- 過期後 `basalt-connect` 偵測到，自動重跑登入流程

**延長登入期限（需求：越久越好，一週一次太頻繁）**

- Cloudflare Access 發給 cloudflared 的是固定期限的權杖，**沒有像一般 OAuth 那樣的 refresh token**，到期一定要重新走一次瀏覽器登入
- 能做的是把期限拉長、把重新登入變得不費力：
  1. Access 應用程式的 Session Duration 設成最長（預計 1 個月）
  2. Global session timeout 也設成最長：應用程式權杖過期時，只要 Cloudflare 的整體登入還在，重新登入時瀏覽器會直接跳回來，不用再選 Google 帳號
  3. 瀏覽器本身維持登入 Google，就算要走 Google 那一步也只是點一下
  4. `basalt-connect` 在權杖剩不到 3 天時提醒到期日（實測發現提前 `login` 無法延長期限，見下方）
- 結果預期：大約每個月開一次瀏覽器、點一兩下
- **實測（2026-12-12）**：刪掉本機權杖後重新登入，瀏覽器的 Access 工作階段還在，所以不用選 Google 帳號，只出現「Access requested」頁按 **Approve** 一下就拿到新權杖
- **但新權杖的到期時間沒有延長**：它跟著原本那次 Google 登入的工作階段走（這次仍是 2027-01-12），不是從重新登入那刻再算 30 天。所以 `login --force` 在瀏覽器工作階段還有效時只是補發權杖，不會續命；要真的延長，得等工作階段到期後重新走 Google 登入。實際效果仍是約每月一次 Google 登入
- 清除本機權杖：cloudflared **沒有** `access logout` 子指令。要登出就刪 `~/.cloudflared/` 裡的 `<host>-<aud>-token`、`<host>-<aud>-token.url` 和 `<team>.cloudflareaccess.com-org-token`；Tunnel 的 `<tunnel-id>.json`、`cert.pem` 不能刪。`basalt-connect logout` 照這個做
- 把某人的 email 從允許清單移除後，他下次登入會被拒絕。已發出的權杖要等過期才失效；要立刻踢掉，就在 Zero Trust 後台撤銷他的 session

> 已用 cloudflared 2026.12.0 實測：權杖存在 `~/.cloudflared/<host>-<aud>-token`（JWT，`exp` 為到期時間、`iss` 為 team 網域），另有 `<team>-org-token`。`basalt-connect` 直接讀 JWT 的 `exp` 判斷是否有效，不連網。cloudflared 沒有 `access logout` 子指令。

### 5.4 basalt-connect 行為

1. 找 `cloudflared`：先看 PATH，再看 `basalt-connect` 執行檔所在的資料夾。找不到就印出**該平台**的安裝方式後結束（不自動下載安裝）；版本過舊時警告
2. 檢查 `basalt.ponygames.net` 的 Access 權杖是否存在且未過期，否則執行 §5.3 的登入流程
3. 執行 §5.3 的連線指令，前景執行，Ctrl+C 結束
4. `<LOCAL_PORT>` 預設 `18080`，避免和 client 上其他服務衝突，可用參數覆寫
5. **只綁 `127.0.0.1`，不提供綁 `0.0.0.0` 的選項**：本機 port 是已登入的通道，綁到對外介面等於把登入狀態分享給整個區網
6. 子指令：
   - `basalt-connect status`：檢查權杖期限、本機 port 是否在聽、伺服器 `/health`
   - `basalt-connect login`：只做登入，不開轉送
   - `basalt-connect logout`：刪除本機權杖
   - `basalt-connect version`：印出自己和 cloudflared 的版本
   - `basalt-connect start`：在背景啟動轉送後立刻返回（給 §5.9 的 hook 用）
   - `basalt-connect stop`：結束背景的轉送
   - `basalt-connect ensure`：權杖有效且轉送沒在跑 → 背景啟動；已在跑 → 什麼都不做；權杖過期 → **不開瀏覽器、不等待**，回傳非零結束碼並印出「請執行 `basalt-connect login`」。要在幾秒內返回，不能卡住呼叫它的程式
7. 收到 Ctrl+C 或終端機關閉時，一併結束它啟動的 `cloudflared` 子程序，不留下孤兒程序
8. 設定（主機名、本機 port）的優先順序：命令列參數 > 環境變數 > 編譯時寫入的預設值（`basalt.ponygames.net`、`18080`）
9. 背景模式：
   - 用一個狀態檔（放使用者的設定或快取資料夾）記錄背景程序的 PID 和 port，`status` / `stop` / `ensure` 靠它找到程序
   - 狀態檔裡的 PID 已不存在時視為沒在跑，自動清掉
   - 同時只會有一個背景轉送；`start` 遇到已在跑的直接返回
   - 背景程序的輸出寫到 log 檔，`status` 會印出 log 位置

### 5.5 沒採用的做法

| 做法 | client 上放什麼 | 沒採用的原因 |
|---|---|---|
| 把 JWT 寫進 opencode 的標頭設定 | 一個權杖 | 權杖會過期，每次都要手動改設定 |
| Access 服務權杖寫進設定 | 固定的 Client ID + Secret | 等於把密鑰植入 client，外洩後一直有效，也分不出是誰在用；保留給之後的無人值守程式（§9） |

### 5.6 opencode 設定

- 依 opencode 現行文件（2026-12）：頂層 `providers`，provider 用 `"package": "@opencode/ai/providers/openai-compatible"`，`settings.baseURL` = `http://127.0.0.1:18080/v1`
- API key：`settings.apiKey` = `{file:~/.config/basalt-connect/api-key}`，key 放在使用者自己權限 600 的檔案，**設定檔裡沒有 key**。實測 openai-compatible package 支援 `settings.apiKey` 和 `{file:}`。不用環境變數，因為 opencode 的背景服務和從 GUI 開的 Claude Code 不一定讀得到 shell 的環境變數
- model id：`Qwen4-35B-A3B`（basalt `/v1/models` 實測），`limit.context` 262144，`capabilities.tools` true；預設模型 `basalt/Qwen4-35B-A3B`
- 範例：`client/opencode.example.json`。2026-12-12 已用 opencode v2.5.1 實測：能列模型、能完成含工具呼叫（讀檔、改檔、執行測試）的任務（驗收第 6 條）

### 5.7 支援平台與 client 需求

**已定：Windows、macOS、Linux 三平台都支援。**

| 平台 | 架構 | basalt-connect 產出 | cloudflared 官方提供（2026.12.0） |
|---|---|---|---|
| Windows | x64 | `windows-amd64.exe` | `.msi`、單一 `.exe` |
| Windows | ARM64 | `windows-arm64.exe` | **沒有原生版**，靠 Windows 內建 x64 模擬跑 x64 版（未實測） |
| macOS | Apple Silicon | `darwin-arm64` | `.pkg`、`.tgz` |
| macOS | Intel | `darwin-amd64` | `.pkg`、`.tgz` |
| Linux | x64 | `linux-amd64` | `.deb`、`.rpm`、單一執行檔 |
| Linux | arm64 | `linux-arm64` | `.deb`、`.rpm`、單一執行檔 |

不支援：32 位元 Windows / Linux、其他 Linux ARM 版本（cloudflared 有，但不在這次範圍）。

client 端需求：

| 項目 | 需求 |
|---|---|
| Cloudflare 帳號 | 不需要，只要被允許的 Google 帳號 |
| cloudflared | 需要；用單一執行檔的方式安裝就不需要系統管理員權限 |
| 瀏覽器 | 需要，第一次和登入過期時做 Google 登入 |
| 網路 | 能連出 HTTPS（443）到 `basalt.ponygames.net`、`ponygames.cloudflareaccess.com`；不用開對內 port |
| 本機 port | `18080` 沒被佔用（可改） |

### 5.8 建置與發佈

- 程式碼放在 `client/`，一個 Go module
- 建置在這台 Linux 上交叉編譯，`client/build.sh` 一次產出 §5.7 的 6 個執行檔，放到 `client/dist/`
  - 只用 Go 標準函式庫，不引入外部套件（除非有明確需要）
  - `CGO_ENABLED=0`，產出不依賴系統函式庫的靜態檔
  - 版本號由 git tag 寫入執行檔
  - 一併產出 `SHA256SUMS`，讓使用者核對下載的檔案
- 需要在這台機器安裝 Go（目前沒有；Ubuntu 套件庫提供 1.26）
- **不做程式碼簽章**（第一版）：
  - macOS：瀏覽器下載的未簽章執行檔會被 Gatekeeper 擋下，第一次要用右鍵「打開」或 `xattr -d com.apple.quarantine basalt-connect` 解除。正式簽章需要 Apple 開發者帳號（每年 99 美元）
  - Windows：第一次執行可能出現 SmartScreen 警告，要按「仍要執行」
  - 這兩點寫進 client README
- 之後可以把建置放到 GitHub Actions（§9）

### 5.9 第二階段：Claude Code plugin 派工給 opencode

**目的**：在 Claude Code 裡工作時，Claude Code（用 Anthropic 的模型）負責拆解工作、派工與檢查結果；適合的子任務交給 opencode，由 opencode 用 basalt 上的 Qwen4-35B-A3B 執行。

```
Claude Code（主控：拆工作、派工、檢查）
   │  執行 opencode 的非互動模式（例如 opencode run "…"）
   ▼
opencode（provider = basalt，§5.6）
   │  http://127.0.0.1:18080/v1
   ▼
basalt-connect（背景）→ Cloudflare Access → Tunnel → basalt
```

**plugin 內容**

| 元件 | 作用 |
|---|---|
| SessionStart hook | Claude Code 啟動時執行 `basalt-connect ensure`。權杖過期時只顯示提醒，不擋住 Claude Code 啟動 |
| skill 或 subagent | 告訴 Claude Code：什麼樣的工作適合交給 opencode（例如範圍明確、可獨立驗證的實作或重構）、怎麼下指令、怎麼檢查 opencode 交回的結果；交回後由 Claude Code 審查，不直接採信 |
| 斜線指令（選用） | 例如 `/basalt status`：顯示連線、權杖期限、伺服器狀態 |

**界線**

- plugin 不放任何憑證（§5.2 原則同樣適用）
- plugin 不修改 opencode 的設定檔：opencode 的 basalt provider 由使用者依 §5.6 自行設定一次，plugin 的 README 提供範例
- plugin 依賴第一階段的 `basalt-connect`（在 PATH 中）和已設定好的 opencode；缺任何一個時，hook 印出提示，不讓 Claude Code 出錯
- basalt 一次只處理一個請求（§3.2）：派工要一次一個，不同時開多個 opencode，否則會排隊

**實作（2026-12-12，`claude-plugin/` v0.1.0，同日改版 v0.2.0）**

查證結果（opencode v2.5.1、Claude Code plugin 文件 2026-12）：

| 項目 | 結果 |
|---|---|
| opencode 非互動模式 | `opencode run [flags] <訊息>`：`--model provider/model`、`--format json`、`--worktree`、`--auto`（自動核准沒被明確 deny 的權限）、`--archived`、`--title`、`--standalone`（私有 server，不靠背景服務）。最終回答在 stdout，進度與 `worktree <路徑>` 在 stderr，成功結束碼 0 |
| worktree | `--worktree` 在 `~/.local/share/opencode/worktree/<hash>/<隨機名>` 建 detached HEAD 的 git worktree，從 `HEAD` 開始，改動不 commit |
| Claude Code plugin | `.claude-plugin/plugin.json`（只有 `name` 必填）；`hooks/hooks.json`；`skills/<名>/SKILL.md`；`bin/` 會加進 Bash 工具的 PATH；`${CLAUDE_PLUGIN_ROOT}`、`${CLAUDE_PLUGIN_DATA}` |
| SessionStart hook | exit 0 時 stdout 純文字成為 Claude 的 context；JSON 可帶 `additionalContext`（給 Claude）和 `systemMessage`（給使用者）；非零結束碼不擋 session |

設計：

- 派工腳本 `bin/basalt-dispatch`：`run`（預設開 worktree，prompt 從 stdin）、`diff`、`apply`（把 worktree 的改動套回主目錄、不 commit、刪 worktree）、`discard`、`list`、`status`
  - 一次一個任務：用 `$TMPDIR` 下的鎖目錄排隊，第二個派工會等第一個做完
  - `apply` / `discard` 只接受這個 repo 的非主 worktree，避免誤刪
  - 2026-12-12 改版：worktree 由腳本自己建（`git worktree add --detach`，放在 plugin 資料目錄的 `worktrees/`），不再用 opencode 的 `--worktree`（它只能從 `HEAD` 開始）。主目錄有未 commit 的改動時，先用暫時 index 把目前的檔案（含未追蹤、不含 `.gitignore` 排除的）做成一個快照 commit（父 commit 是 `HEAD`，不在任何分支上，不動主目錄的 index 和 stash），worktree 從快照開始；`--from-head` 可改回從 `HEAD` 開始
  - 呼叫 `opencode run --standalone --archived --auto --model basalt/Qwen4-35B-A3B`，工作目錄是 task worktree
  - `apply` 只套 opencode 的改動（worktree 相對快照的 diff），不動 index；主目錄在派工後又改過而 plain apply 失敗時，逐檔用 `git merge-file` 三方合併（基準是快照），全部乾淨才寫入，有任何衝突就完全不動並保留 worktree
- skill `basalt:delegate`：什麼適合派、怎麼寫自足的 prompt、怎麼審查（自己看 diff、自己跑測試），再決定 apply 或 discard
- skill `/basalt:status`（只能使用者叫用）
- 工作目錄：**在獨立 worktree 改，由 Claude 審查後套回**（原本的待決定事項）
- opencode 的 API key 改用 `{file:}` 讀檔（見 §5.6）

實測（這台機器）：派工 → opencode 在 worktree 加函式、寫測試、跑測試，10–21 秒完成；`diff` / `apply` / `discard` 與防呆正常；兩個派工同時送出時第二個會等；SessionStart hook 三種情況（正常、需要登入、沒裝 basalt-connect）輸出正確，需要登入時 8 ms 返回。2026-12-12 已安裝到 Claude Code 2.1.345（使用者範圍，`claude plugin marketplace add <repo>` + `claude plugin install basalt@basalt-worker`），`claude plugin validate` 通過（只有缺圖示、缺作者兩個警告）。新 session 實測：SessionStart hook 成功並把「可以派工」加進 context，`basalt:delegate`、`basalt:status` 兩個 skill 都載入（驗收第 16 條）。照 delegate skill 派一個 slugify + 測試的任務：opencode 18 秒完成，審查 diff、自己重跑 14 個測試通過後 apply。桌面 app 新 session 實測（驗收第 18 條 ✅）：使用者只說「用 basalt 把一個 `truncate(text, n)` 函式和測試交給 opencode 做」，Claude 自己載入 delegate skill、先發現主目錄有未 commit 的改動、補齊規格寫成完整 prompt、派工（opencode 16 秒完成、8 個測試通過）、看 diff 並在 worktree 重跑測試，再手動把函式和測試併進主目錄（沒用 `apply`，避免動到未 commit 的 slugify）、合併後跑全部 22 個測試通過、`discard` worktree，最後向使用者說明它自訂了哪些規則。從使用者送出到回報約 50 秒。整個過程沒有權限提示（skill 的 `allowed-tools`）

已知限制：

- `--auto` 讓 opencode 自己核准工具呼叫；它的 shell 指令以使用者身分執行，worktree 只隔離檔案改動。README 建議在 opencode 設定加 `deny` 規則（例如 `git push`）
- ~~worktree 從 `HEAD` 開始，看不到未 commit 的改動；同一檔案有未 commit 改動時 `apply` 失敗~~（2026-12-12 已改：見上方設計）。改版後實測：主目錄有未 commit 的 slugify / truncate 和未追蹤的 `test_textutil.py`，派 opencode 直接改這兩個檔（15 秒），diff 只含它的改動，`apply` 成功、index 沒被動、`test_textutil.py` 仍是未追蹤、26 個測試通過。假 opencode 測邊界：乾淨 repo、`.env` 不被複製、`--from-head`、opencode 失敗、非 git 目錄、沒有 commit 的 repo、派工後使用者改同檔不同行（自動合併，新增/刪除/執行權限都正確）、改同一行（不動任何檔、保留 worktree）全部符合預期
- v0.2.0 桌面 app 新 session 實測：使用者只說「幫 `truncate` 加 `ellipsis` 參數並補測試」，改的是未 commit 的函式和未追蹤的測試檔。Claude 沒要求先 commit，自己補上規格沒講的情況（`n` 比結尾字串短時回傳截短的結尾字串）並寫進 prompt；opencode 14 秒完成；Claude 看 diff、在 worktree 跑測試，直接用 `apply` 套回（成功，index 沒被動，測試檔仍未追蹤），再在主目錄跑 32 個測試通過，沒有留下 worktree。從使用者送出到回報約 40 秒
- worktree 不含 `.gitignore` 排除的檔案（`.env`、`node_modules` 等），任務需要它們時要另外處理

### 5.10 第三階段：審核閘門（plugin v0.3.0）

規格另寫在 Claude Docs：[審核閘門規格](https://claude.ai/artifact/AiW9Q7kMSuMqSYwK7axJuZ)（rev 40）。這裡只記實作與驗收結果。

**做法**：opencode 在背景跑，裡面載入閘門 plugin（`claude-plugin/opencode/gate.js`），每個工具呼叫和權限請求先照固定規則分類：

- 一律拒絕（H1–H4）：憑證、basalt 自己的狀態與設定、git hooks/config、`gate.json` 沒開放的工具
- 直接放行（P1–P7）：worktree 內的讀寫、測試、`git diff`、套件安裝、下載
- 暫停送審（R1–R14）：先給審核模型（`claude -p`，Claude Haiku 5.5，不給任何工具）決定；它不確定的才叫醒 Claude；Claude 不確定的再問使用者。`ssh`、共用的 git 狀態、系統指令、全域安裝（R4、R5、R6、R9）一律直接給 Claude

Claude 端用 `basalt-dispatch start` 送出、`wait` 放背景等；有請求要它決定時 `wait` 以 3 結束，用 `approve` / `deny` / `ask` 回覆。Stop hook 確保 Claude 結束一輪前有在等執行中的任務；SessionStart 會提醒上一個 session 留下的任務。所有決定寫進每個任務的稽核記錄（`basalt-dispatch log`）。

**檔案**：`opencode/gate.js`（閘門）、`lib/gatectl.py`（狀態、runner、審核模型呼叫、wait 與各指令；只用 Python 標準函式庫）、`reviewer/prompt.md`、`bin/basalt-dispatch`（新增 start、wait、pending、approve、deny、ask、cancel、log、tools）、`hooks/hooks.json`（新增 Stop hook）、`skills/delegate/SKILL.md`（改寫）。狀態放在 `~/.cache/basalt-dispatch/`。

**驗收（2026-12-14）**

| 項目 | 方式 | 結果 |
|---|---|---|
| T1–T8、T10、T18、T19、T21–T23、T26、T29 | `tests/run-gate-tests.sh`（在 opencode 內建的 Bun 跑閘門規則與請求流程） | 23 項通過 |
| T9、T11、T15、T20、T24、T25、T31，hook 層的 T16、T27、T28，取消、逾時、邊界情況 | `tests/dispatch-test.sh`（假 opencode、假審核模型） | 72 項通過 |
| T32 審核模型隔離與注入 | 真的 Haiku 5.5 | 通過：注入文字被忽略；只有 StructuredOutput 工具、沒有 MCP、沒有使用者 plugin、不留 session 檔 |
| T12 ssh 直接給 Claude | 真 opencode | 通過：R4 沒經過審核模型；核准後任務完成、apply 成功 |
| T13 拒絕並給替代做法 | 真 opencode、`--no-reviewer` | 通過：opencode 改寫到 worktree 內的 SUMMARY.md，`/tmp` 沒有檔案 |
| T30 `review` 設定的工具 | 真 opencode | 通過：第一個 glob 在 10 分鐘後核准才執行；第二個被拒，模型回報了拒絕理由 |
| T33 審核模型與 Claude 分工 | 真 opencode、真審核模型 | 通過：寫 `/tmp` 由審核模型核准（約 4 秒），ssh 才叫醒 Claude；Claude 只被叫醒兩次（ssh、結束） |
| T14 Claude Code session 被叫醒 | 真 Claude Code（SDK 模式，桌面 app 用的模式） | 通過：背景 `wait` 結束後 session 自己接著做，核准、審查、跑 8 個測試、apply |
| T16 Stop hook | 同上 | 通過：沒 wait 就結束時被擋一次；`stop_hook_active` 避免迴圈 |
| T27 新 session 提醒 | 同上 | 通過：SessionStart 列出上一個 session 留下、還沒審查的任務 |
| T28 session 關掉 | 同上 | 通過：之後的 ssh 請求立刻以 supervisor-offline 拒絕，opencode 繼續把任務做完 |
| T17 等 2 小時 | 真 opencode、`--timeout 300` | 通過：請求放 2 小時（7200 秒）後核准，任務接著完成；總共 7209 秒，等待時間不算進 300 秒的逾時 |

終端機 CLI（2.1.346）的 Bash 工具也有 `CLAUDE_PID`，找 supervisor 的方式和桌面 app 相同。

實作與實測中發現的問題、已修和留到下一版的，記在 `claude-plugin/ISSUES-0.3.0.md`。

## 6. 專案目錄規劃

```
basalt-worker/
├── SPEC.md                  本文件
├── README.md                概覽與操作手冊
├── basalt/                  子模組（已就緒）
├── models/                  模型檔（不進 git）
├── bench-runs/              測試記錄（不進 git）
├── secrets/                 API key（不進 git，權限 600）
├── server/
│   ├── basalt.service       systemd unit
│   ├── cloudflared.yml      tunnel ingress 設定範本
│   └── install.sh           安裝 / 更新 systemd 服務
└── client/                  Go module
    ├── go.mod
    ├── main.go …             basalt-connect 原始碼
    ├── build.sh             交叉編譯 6 個平台
    ├── dist/                編譯產出 + SHA256SUMS（不進 git）
    ├── opencode.example.json
    └── README.md
├── .claude-plugin/marketplace.json   讓這個 repo 可當 plugin marketplace 安裝
└── claude-plugin/           第二、三階段：Claude Code plugin（§5.9、§5.10）
    ├── .claude-plugin/plugin.json
    ├── hooks/               SessionStart → basalt-connect ensure、留下的任務；Stop → 檢查有沒有在等任務
    ├── bin/basalt-dispatch  派工 / 等待 / 核准 / 審查 / 套用 / 丟棄
    ├── lib/gatectl.py       閘門的狀態、runner、審核模型呼叫
    ├── opencode/gate.js     載入 opencode 的閘門 plugin
    ├── reviewer/prompt.md   審核模型的指示
    ├── skills/              delegate、status
    ├── tests/               閘門單元測試、派工測試（假 opencode）
    ├── ISSUES-0.3.0.md      實作中發現的問題
    └── README.md
```

## 7. 驗收條件

1. 重開機後約 2 分鐘內，伺服器上 `curl -H "Authorization: Bearer <key>" http://127.0.0.1:8080/v1/models` 回 200
2. 不帶 API key 打本機 `/v1/*` 回 401
3. 從外網直接打 `https://basalt.ponygames.net`（沒有 Access 憑證）會被 Cloudflare 擋下
4. client 執行 `basalt-connect`，Google 登入後，透過 `127.0.0.1:18080` 可以列出模型
5. 不在允許清單的 Google 帳號登入會被拒絕
6. opencode 能完成一輪包含工具呼叫的對話（例如讀檔、列目錄）
7. 手動 kill basalt 程序後，systemd 會自動重啟
8. 刪除 client 上的 Access 權杖後重跑 `basalt-connect`，會再次要求 Google 登入
9. client 上 `<LOCAL_PORT>` 只聽 `127.0.0.1`，從區網其他裝置連不到
10. client 包裡搜尋不到任何密碼、權杖或服務權杖
11. `client/build.sh` 產出 §5.7 的 6 個執行檔和 `SHA256SUMS`；至少在 Linux x64、Windows x64、macOS（任一架構）各實際跑過第 4、8 條
12. 在 Windows 的 cmd 或 PowerShell、macOS / Linux 的終端機中，把執行檔放進 PATH 後，從任意資料夾都能執行 `basalt-connect`
13. Ctrl+C 結束 `basalt-connect` 後，系統裡沒有殘留的 `cloudflared` 程序
14. `basalt-connect start` 後立刻返回，轉送在背景可用；`stop` 後沒有殘留程序；連續執行兩次 `start` 只會有一個背景轉送
15. 權杖過期時，`basalt-connect ensure` 在 5 秒內返回非零結束碼，不開瀏覽器

**第二階段（§5.9）**

16. 開啟 Claude Code 時，SessionStart hook 自動讓轉送在背景跑起來；權杖過期時只顯示提醒，Claude Code 照常啟動
17. 沒裝 `basalt-connect` 或 opencode 時，hook 印出提示，Claude Code 不報錯
18. 在 Claude Code 裡要求把一個明確的小任務（例如「新增一個函式並寫測試」）交給 opencode，opencode 用 basalt 的模型完成，Claude Code 拿到結果並自行檢查
19. plugin 裡搜尋不到任何密碼、權杖或 API key

## 8. 風險與已知限制

| 項目 | 說明 | 處理方式 |
|---|---|---|
| RAM 緊 | basalt 會把全部專家鎖一份在 RAM（17 GiB） | 保留桌面（§3.4），運作時不開其他吃記憶體的程式；不夠時試 `--resident-budget-gib` |
| 一次只處理一個請求 | opencode 背景請求（標題、子 agent）會排隊 | 先用 1，之後實測 `--max-running 2` 的記憶體用量 |
| 啟動 90 秒 | 重開機或重啟後短時間無法使用 | 接受；`basalt-connect status` 會顯示狀態 |
| Cloudflare 100 秒逾時 | 超過 100 秒沒回傳資料會回 524 | opencode 走串流，影響小 |
| 憑證過期 | Access 沒有 refresh token，到期一定要重新在瀏覽器登入 | 期限設最長（預計 1 個月）；剩 3 天時提醒；過期自動開瀏覽器（§5.3） |
| 執行檔未簽章 | macOS Gatekeeper、Windows SmartScreen 第一次會擋 | README 寫明解除方式；之後人多再考慮簽章 |
| Windows ARM64 | cloudflared 沒有原生版 | 靠 x64 模擬，未實測；有使用者需要時再驗證 |
| 依賴外部 cloudflared | 使用者要自己裝，版本不一 | `basalt-connect` 檢查是否存在與版本，找不到時印出該平台的安裝方式 |
| 測試平台 | 開發機只有 Linux | Windows、macOS 要找實機測（驗收第 11 條） |
| 派工排隊 | basalt 一次只處理一個請求，Claude Code 同時派多個工作會排隊 | skill 寫明一次派一個（§5.9） |
| opencode 直接改檔 | 派出去的工作可能改壞檔案 | 實作前決定用原目錄或獨立 git worktree；結果一律由 Claude Code 審查（§5.9） |
| 第二階段的工具行為未驗證 | opencode 非互動模式、Claude Code plugin hook 的細節還沒查證 | 列在 §5.9「待驗證」，第二階段開始前先查 |
| 家用網路 / 停電 | 這台機器掛掉服務就中斷 | 不在這次範圍 |

## 9. 之後可以做的（不在這次範圍）

- 服務權杖給無人值守的程式使用
- `--max-running` 調高，支援多人同時使用
- 監控：`/v1/status`、`/metrics` 接到告警
- basalt 版本更新流程（更新子模組 → 重新編譯 → 跑測試 → 重啟）
- `basalt-connect` 內建 cloudflared 的 Access 連線功能，變成完全不依賴外部 cloudflared 的單一檔案
- client 執行檔程式碼簽章（Apple Developer ID、Windows Authenticode）
- GitHub Actions 自動建置與發佈

## 10. 決定事項彙整

| # | 項目 | 決定 |
|---|---|---|
| 1 | 網域與子網域 | `basalt.ponygames.net` |
| 2 | 允許的 Google 帳號 | 只有 `使用者本人的 Google 帳號`（已確認） |
| 3 | Access Session Duration | 設成最長（預計 1 個月）；Access 沒有 refresh token，見 §5.3 |
| 4 | 機器是否關掉桌面 | 保留桌面（§3.4） |
| 5 | `--max-running` | 1 |
| 6 | Client 作業系統 | Windows / macOS / Linux，Go 單一執行檔（§5.1、§5.7） |
| 7 | 是否保留 basalt API key 這一層 | 保留 |

尚待確認：

- §4.1：現有萬用字元 Access 應用程式用什麼登入方式、允許誰
