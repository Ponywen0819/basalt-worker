# LLM 服務（provider）

總覽見 [SPEC.md](../SPEC.md)；環境現況見 [docs/operations.md](../docs/operations.md)。

## 1. 目的與責任

在伺服器上用 basalt 提供 Qwen4-35B-A3B 的 OpenAI 相容 API，並讓使用者電腦上的 opencode 透過 `basalt` provider 使用它。從使用者電腦連到伺服器的路徑見 [network.md](network.md)。

## 2. 介面

| 介面 | 內容 |
|---|---|
| `http://127.0.0.1:8080/v1/*`（伺服器本機） | OpenAI 相容 API，要 `Authorization: Bearer <API key>`；不帶 key 回 401 |
| `http://127.0.0.1:8080/health` | 不需要 key；回報模型是否已載入與載入進度（`basalt-connect status` 使用） |
| 模型 | `Qwen4-35B-A3B`，context 262144 |
| opencode provider（使用者電腦） | provider `basalt`、model `basalt/Qwen4-35B-A3B`，base URL `http://127.0.0.1:18080/v1`（`basalt-connect` 的本機轉送） |

## 3. 行為

- 一次處理一個請求，其他請求排隊。
- 開機後自動啟動，不需要使用者登入；異常結束時自動重啟。
- 啟動到可用約 60–90 秒，期間 `/health` 回報載入進度。
- 可用記憶體低於保留量時，先把對話暫存到磁碟或丟掉，不讓整台機器卡住。

## 4. 安全考量

- basalt 只聽 `127.0.0.1`，外部只能經 Tunnel 進來。
- API key 隨機產生，伺服器上只存在 `secrets/basalt-api-key`（權限 600，`secrets/` 不進 git）。
- 使用者電腦上的 key 放在使用者自己權限 600 的檔案；opencode 設定用 `{file:…}` 讀取，設定檔裡沒有 key。

## 5. 設定

- `server/basalt.service`：`basalt serve` 帶 `--kv nvfp4 --max-context 262144 --ple-io direct --api-key-file <repo>/secrets/basalt-api-key`；`--max-running`、`--ram-reserve-mib` 用預設值（1、2048 MiB）。安裝方式見 [operations.md §2](../docs/operations.md#2-伺服器服務)。
- `client/opencode.example.json`：

| 欄位 | 值 |
|---|---|
| `providers.basalt.package` | `@opencode/ai/providers/openai-compatible` |
| `settings.baseURL` | `http://127.0.0.1:18080/v1` |
| `settings.apiKey` | `{file:~/.config/basalt-connect/api-key}` |
| model `Qwen4-35B-A3B` | `limit.context` 262144、`limit.output` 32768、`capabilities.tools` true |
| 預設模型 | `basalt/Qwen4-35B-A3B` |

plugin 不修改使用者的 opencode 設定；provider 由使用者照 `client/README.md` 設定一次。

## 6. 驗收條件

| # | 條件 |
|---|---|
| PR-1 | 重開機後約 2 分鐘內，伺服器上帶 API key 打 `/v1/models` 回 200 |
| PR-2 | 不帶 API key 打 `/v1/*` 回 401 |
| PR-3 | opencode 能完成一輪包含工具呼叫的對話 |
| PR-4 | 手動 kill basalt 程序後，systemd 自動重啟 |

## 7. 限制

| 項目 | 說明 |
|---|---|
| RAM 緊 | basalt 把全部專家鎖一份在 RAM，桌面也佔一部分；運作時不能開吃記憶體的程式 |
| 一次一個請求 | opencode 的背景請求（標題、子代理）要排隊 |
| 啟動要 60–90 秒 | 重開機或重啟後短時間無法使用 |

## 8. 設計決定

| 項目 | 決定 | 理由 |
|---|---|---|
| API key | 保留 | Access 設定出錯時的最後防線 |
| `--max-running` | 1 | RAM 有限 |
| 桌面 | 保留 | 這台機器也當一般電腦用 |
| opencode 的 key | 用 `{file:}` 讀權限 600 的檔案 | 設定檔裡沒有 key；opencode 背景服務與 GUI 啟動的程式不一定讀得到 shell 的環境變數 |

## 9. 已知問題與待辦

1. PR-4 還沒驗證。

之後可以做的：

- 調高 `--max-running`，支援多人同時使用
- 監控：`/v1/status`、`/metrics` 接到告警
- basalt 版本更新流程（更新子模組 → 重新編譯 → 跑測試 → 重啟）
