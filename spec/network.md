# 網路（network）

總覽見 [SPEC.md](../SPEC.md)；Cloudflare 後台設定與建置見 [docs/operations.md](../docs/operations.md)。

## 1. 目的與責任

讓使用者電腦上的程式用一個本機位址使用伺服器上的 basalt，而且只有使用者本人的 Google 帳號連得進去。包含伺服器上的 cloudflared Tunnel、Cloudflare Access，以及使用者電腦上的 `basalt-connect`（Go 單一執行檔，Windows／macOS／Linux）。

## 2. 介面

**本機位址**：`http://127.0.0.1:18080/v1`，轉送到伺服器的 basalt（API key 仍由呼叫端帶）。

**`basalt-connect` 指令**：

| 指令 | 作用 |
|---|---|
| `basalt-connect` | 需要時先登入，再在前景轉送，Ctrl+C 結束 |
| `login [--force]` | 只登入；`--force` 即使權杖仍有效也重新登入 |
| `start` | 在背景啟動轉送後返回 |
| `ensure` | 需要時在背景啟動；永遠不開瀏覽器，給 hook 用 |
| `stop` | 結束背景轉送 |
| `status` | 登入期限、轉送狀態、伺服器是否已載入模型 |
| `logout` | 結束轉送並刪除本機的 Access 登入 |
| `version`、`help` | 版本、說明 |

**參數**：`--host`（環境變數 `BASALT_HOST`，預設 `basalt.ponygames.net`）、`--port`（`BASALT_PORT`，預設 `18080`）；優先順序為參數、環境變數、編譯時的預設值。

**結束碼**（hook 與 basalt-dispatch 依賴）：

| 碼 | 意思 |
|---|---|
| 0 | 成功 |
| 1 | 錯誤 |
| 2 | 需要登入 |
| 3 | port 被佔用，或另一個轉送在跑 |
| 4 | 找不到 cloudflared |
| 64 | 參數錯誤 |

## 3. 行為

- **連線路徑**：`basalt-connect` 執行外部的 `cloudflared access tcp`，經 Cloudflare Access 與 Tunnel（TCP 模式）到伺服器的 `127.0.0.1:8080`。
- **登入**：開瀏覽器用 Google 登入，取得的 Access 權杖約 30 天到期。Access 沒有 refresh token，到期就要再登入；瀏覽器的 Access 工作階段還在時重新登入，新權杖與舊的同時到期，不會延長。
- **到期提醒**：剩不到 3 天時，前景、`start`、`ensure` 都會提醒到期日。
- **`ensure`**：權杖無效時回傳 2、提示執行 `basalt-connect login`，不開瀏覽器、不等待使用者。
- **背景轉送**：同時只會有一個；重複 `start` 或 `ensure` 不會開第二個；關掉啟動它的終端機也不會停。已有別的 host 或 port 的轉送在跑時回傳 3。
- **結束**：Ctrl+C、`stop` 結束後不留下 cloudflared 程序。
- **`logout`**：刪除這個主機在本機的 Access 權杖，不動 Tunnel 憑證。
- **找不到 cloudflared**：先找 PATH，再找 `basalt-connect` 所在的資料夾；都沒有就印出該平台的安裝方式，不自動下載。版本太舊時警告。

## 4. 安全考量

- Access 原則只允許使用者本人的 Google 帳號。
- 伺服器不開對外 port；Tunnel 由伺服器主動連出。
- `basalt-connect` 只綁 `127.0.0.1`，沒有參數能改：這個 port 等於已登入的通道。
- `basalt-connect` 不含任何憑證。Access 權杖由 cloudflared 存在使用者的 `~/.cloudflared/`。
- 從原則移除一個帳號後，已發出的權杖到期前仍有效；要立刻停用得在 Zero Trust 後台撤銷 session。

## 5. 設定

- `server/cloudflared.yml`：Tunnel `basalt`；`basalt.ponygames.net` → `tcp://127.0.0.1:8080`，其他主機名回 404。
- `server/cloudflared.service`：以 systemd user 服務執行 Tunnel，排在 basalt 之後啟動。
- Cloudflare 後台（Access 應用程式、原則、識別提供者、工作階段）：見 [operations.md §4](../docs/operations.md#4-cloudflare-後台設定)。
- `basalt-connect` 的預設主機名與 port 可在建置時改：見 [operations.md §5](../docs/operations.md#5-建置與發佈-basalt-connect)。

## 6. 驗收條件

| # | 條件 |
|---|---|
| NW-1 | 沒有 Access 憑證直接打 `https://basalt.ponygames.net`，被 Cloudflare 擋下 |
| NW-2 | 執行 `basalt-connect`、Google 登入後，透過 `127.0.0.1:18080` 能列出模型 |
| NW-3 | 不在允許清單的 Google 帳號登入會被拒絕 |
| NW-4 | 刪除本機 Access 權杖後重跑 `basalt-connect`，會再次要求登入 |
| NW-5 | 本機 port 只聽 `127.0.0.1` |
| NW-6 | client 原始碼與發佈的執行檔裡沒有任何密碼、權杖或 API key |
| NW-7 | `client/build.sh` 產出 6 個平台的執行檔與 `SHA256SUMS`；在 Linux x64、Windows x64、macOS 各跑過 NW-2、NW-4 |
| NW-8 | 執行檔放進 PATH 後，從任意資料夾都能執行（Windows 的 cmd 與 PowerShell、macOS／Linux 的終端機） |
| NW-9 | Ctrl+C 結束後，沒有殘留的 cloudflared 程序 |
| NW-10 | `start` 立刻返回且轉送可用；`stop` 後沒有殘留程序；連續兩次 `start` 只有一個背景轉送 |
| NW-11 | 權杖過期時，`ensure` 在 5 秒內回傳非零結束碼，不開瀏覽器 |

## 7. 限制

| 項目 | 說明 |
|---|---|
| Cloudflare 100 秒逾時 | 超過 100 秒沒回傳資料會回 524；opencode 走串流，影響小 |
| 約每月登入一次 | Access 沒有 refresh token |
| 執行檔未簽章 | macOS Gatekeeper、Windows SmartScreen 第一次會擋，解除方式寫在 `client/README.md` |
| 依賴外部 cloudflared | 使用者要自己安裝；Windows ARM64 沒有原生版，要用 x64 版在模擬下跑 |

## 8. 設計決定

| 項目 | 決定 | 理由 |
|---|---|---|
| 對外連線 | Cloudflare Tunnel + Access，只允許本人的 Google 帳號 | 不開 port、不暴露 IP |
| Access 工作階段 | 應用程式、原則、全域都設 1 個月 | 沒有 refresh token，越長越少登入 |
| client 形式 | Go 單一執行檔，呼叫外部 cloudflared | 不依賴 shell，跨平台；cloudflared 內部程式碼沒有穩定介面 |
| client 憑證 | 不放任何憑證，權杖由使用者自己登入取得 | 不怕外洩；分得出是誰在用 |
| 沒採用：把 JWT 寫進 opencode 設定 | — | 權杖會過期，每次都要改設定 |
| 沒採用：Access 服務權杖 | — | 等於把密鑰放進 client；保留給之後的無人值守程式 |

## 9. 已知問題與待辦

1. Access 應用程式 `basalt` 仍接受 One-time PIN；要不要只留 Google 待決定（只留 Google 的話，Google 出問題時沒有備用登入）。
2. 只在 Linux 實測過；NW-2、NW-4、NW-7、NW-8 要在 Windows、macOS 實機驗證，Windows ARM64 的 cloudflared 模擬也沒試過。
3. NW-3 還沒驗證。

之後可以做的：

- 服務權杖給無人值守的程式使用
- `basalt-connect` 內建 Access 連線，不再依賴外部 cloudflared
- 執行檔程式碼簽章（Apple Developer ID、Windows Authenticode）
- GitHub Actions 自動建置與發佈
