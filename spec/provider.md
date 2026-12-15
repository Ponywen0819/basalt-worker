# LLM 服務（provider）

總覽與其他部分見 [SPEC.md](../SPEC.md)。

## 1. 範圍

伺服器上的 basalt 推理服務、模型、API key、伺服器端的安裝，以及使用者電腦上 opencode 指到這個服務的 provider 設定。從使用者電腦連到伺服器的路徑（Tunnel、Access、`basalt-connect`）見 [network.md](network.md)。

## 2. 硬體與軟體

| 項目 | 值 |
|---|---|
| GPU | RTX 5070 Ti 16 GB（sm_120），驅動 620.73.04 |
| RAM | 30 GiB |
| CUDA / 編譯器 | CUDA 13.5、GCC 15.2、CMake 4.2.3、Ninja 1.13.2 |
| basalt | 子模組 `basalt/`（https://github.com/jesdga95/basalt.git），commit `488350d31`（`v0.7.3-75-g488350d31`），以 `-DBASALT_MODELS=qwen4exp` 編譯，執行檔 `basalt/bin/basalt` |
| 模型 | `models/Qwen4-35B-A3B-NVFP4.basalt`（32.02 GiB，不進 git） |

## 3. basalt 服務

systemd user unit 範本 `server/basalt.service`，由 `server/install.sh`（§4）安裝成 `~/.config/systemd/user/basalt-worker-basalt.service`（`@REPO@` 換成 repo 路徑）：

```
WorkingDirectory=<repo>/basalt
Environment=PATH=/usr/local/cuda/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=<repo>/basalt/bin/basalt serve <repo>/models/Qwen4-35B-A3B-NVFP4.basalt \
    --kv nvfp4 --max-context 262144 --ple-io direct \
    --api-key-file <repo>/secrets/basalt-api-key
Restart=on-failure    RestartSec=10
TimeoutStartSec=300   TimeoutStopSec=60   KillMode=mixed
WantedBy=default.target
```

- 監聽 `127.0.0.1:8080`（basalt 的預設值）。
- `--max-running` 用預設值 1：一次處理一個請求。basalt 對這個模型支援到 64 個，但每多一個都要多佔記憶體。
- `--ram-reserve-mib` 用預設值 2048：可用記憶體低於它時，basalt 先把對話暫存到磁碟或丟掉，不讓整台機器卡住。
- API key：隨機產生，存在 `secrets/basalt-api-key`，權限 600；`secrets/` 在 `.gitignore` 裡。`/v1/*` 不帶 key 回 401；`/health` 不需要 key。
- 啟動到能服務約 60–90 秒。log：`journalctl --user -u basalt-worker-basalt`。
- 這台機器保留桌面。basalt 運作時可用 RAM 最少只剩約 3.2 GiB，GPU 也被桌面佔約 1.5 GiB，所以 basalt 運作時不要開吃記憶體的程式。

實測效能與記憶體（`bench-runs/run1/`，不進 git）：

| 項目 | 數值 |
|---|---|
| 對話 / 長文 / 結構化輸出生成 | 309 / 261 / 747 tok/s |
| 讀提示 64K / 128K | 18,834 / 18,421 tok/s |
| VRAM | 專家快取 10.0 GiB，最高用量 15.2 GiB |
| 系統 RAM | 最高總用量 27.3 GiB（含桌面約 5.7 GiB），沒用到 swap |

## 4. 伺服器安裝（`server/install.sh`）

`install.sh` 同時安裝 basalt 服務與 cloudflared 服務（cloudflared 見 [network.md §2](network.md#2-cloudflared-tunnel伺服器)）。

1. 檢查這些檔案存在，缺一個就停：`basalt/bin/basalt`、模型檔、`secrets/basalt-api-key`、`basalt/.venv/bin/python`、`/usr/local/bin/cloudflared`、`server/cloudflared.yml`。
2. 把 `server/basalt.service`、`server/cloudflared.service` 的 `@REPO@` 換成 repo 路徑，寫到 `~/.config/systemd/user/basalt-worker-basalt.service`、`basalt-worker-cloudflared.service`，並把 cloudflared unit 的 `After=` 改指向 `basalt-worker-basalt.service`。
3. `systemctl --user daemon-reload`，啟用兩個服務。
4. 使用者沒開 linger 時執行 `loginctl enable-linger`，讓開機不登入也會啟動。
5. 沒有 `--no-start` 時，重啟兩個服務。

## 5. opencode 的 basalt provider

opencode 的 basalt provider 由使用者自己設定一次；plugin 不改使用者的 opencode 設定檔。範例是 `client/opencode.example.json`：

| 欄位 | 值 |
|---|---|
| `providers.basalt.package` | `@opencode/ai/providers/openai-compatible` |
| `settings.baseURL` | `http://127.0.0.1:18080/v1`（`basalt-connect` 的本機轉送） |
| `settings.apiKey` | `{file:~/.config/basalt-connect/api-key}`：key 放在使用者自己權限 600 的檔案，設定檔裡沒有 key |
| model | `Qwen4-35B-A3B`，`limit.context` 262144、`limit.output` 32768、`capabilities.tools` true |
| 預設模型 | `basalt/Qwen4-35B-A3B` |

這台機器的 `~/.config/opencode/opencode.json` 用同樣的設定，只是 `apiKey` 直接指到 `{file:<repo>/secrets/basalt-api-key}`。

使用者拿到 API key 的方式與存放步驟寫在 `client/README.md`。

## 6. 驗收

| # | 條件 | 狀態 |
|---|---|---|
| PR-1 | 重開機後約 2 分鐘內，伺服器上帶 API key 打 `http://127.0.0.1:8080/v1/models` 回 200 | 通過 |
| PR-2 | 不帶 API key 打本機 `/v1/*` 回 401 | 通過 |
| PR-3 | opencode 能完成一輪包含工具呼叫的對話 | 通過 |
| PR-4 | 手動 kill basalt 程序後，systemd 自動重啟 | 未測 |

## 7. 限制

| 項目 | 說明 | 處理方式 |
|---|---|---|
| RAM 緊 | basalt 把全部專家鎖一份在 RAM（約 17 GiB），桌面也佔一部分 | basalt 運作時不開其他吃記憶體的程式；不夠時試 `--resident-budget-gib` |
| 一次只處理一個請求 | `--max-running 1`：opencode 的背景請求（標題、子代理）排隊 | 接受 |
| 啟動 60–90 秒 | 重開機或重啟後短時間無法使用 | `basalt-connect status` 顯示載入進度 |

## 8. 設計決定

| 項目 | 決定 | 理由 |
|---|---|---|
| basalt API key | 保留 | Access 設定出錯時的最後防線 |
| `--max-running` | 1 | 這台的 RAM 有限 |
| 桌面 | 保留 | 這台機器也當一般電腦用 |
| opencode 的 API key | 用 `{file:}` 讀權限 600 的檔案 | 設定檔裡沒有 key；opencode 背景服務與 GUI 啟動的程式不一定讀得到 shell 的環境變數 |

## 9. 已知問題與待辦

1. PR-4 還沒測。

之後可以做的：

- 調高 `--max-running`，支援多人同時使用
- 監控：`/v1/status`、`/metrics` 接到告警
- basalt 版本更新流程（更新子模組 → 重新編譯 → 跑測試 → 重啟）
