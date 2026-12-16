# basalt-worker 規格總覽

## 1. 目的

在家裡這台有 GPU 的機器上用 basalt 跑 Qwen4-35B-A3B，讓使用者在自己的電腦上安全地使用它：opencode 直接用這個模型寫程式，Claude Code 則把範圍明確的工作派給 opencode，並由一道審核閘門控管 opencode 能做的事。

不做的事：

- 多台 GPU、多模型、負載平衡
- 計費、用量配額、使用者管理
- 給無人值守程式用的服務權杖
- 修改 basalt 原始碼（子模組固定在一個 commit）
- 把 opencode 關進 sandbox：審核閘門是警報器，不是隔離

## 2. 架構

```mermaid
flowchart TB
  subgraph client["使用者電腦"]
    cc["Claude Code<br/>basalt plugin"]
    disp["basalt-dispatch（派工）"]
    oc["opencode<br/>（帶審核閘門）"]
    bc["basalt-connect<br/>127.0.0.1:18080"]
    cc --> disp --> oc
    oc -- "http://127.0.0.1:18080/v1" --> bc
  end
  access["Cloudflare Access<br/>只允許指定的 Google 帳號"]
  subgraph server["這台機器"]
    cf["cloudflared<br/>systemd user 服務"]
    basalt["basalt serve<br/>只聽 127.0.0.1:8080，要 API key"]
    cf -- "tcp://127.0.0.1:8080" --> basalt
  end
  bc -- "cloudflared access tcp<br/>HTTPS / WebSocket，帶 Access 權杖" --> access
  access -- "Cloudflare Tunnel<br/>由伺服器主動連出" --> cf
```

| 部分 | 負責 | 提供給其他部分 | 規格 |
|---|---|---|---|
| LLM 服務 | 在伺服器上提供 Qwen4-35B-A3B 的 OpenAI 相容 API | 伺服器本機上要 API key 的 `/v1`；opencode 的 `basalt` provider | [provider.md](spec/provider.md) |
| 網路 | 讓使用者電腦安全連到伺服器，只放行使用者本人 | 使用者電腦上的 `http://127.0.0.1:18080/v1`；`basalt-connect ensure` 的結束碼 | [network.md](spec/network.md) |
| 派工 | 把工作交給 opencode、有事時叫醒 Claude、審查後套回 | `basalt-dispatch` 指令；每個任務一個 worktree 與任務目錄 | [dispatch.md](spec/dispatch.md) |
| 審核閘門 | 控管 opencode 在 worktree 以外的每個操作 | 分類規則；送審請求與決定的檔案格式 | [gate.md](spec/gate.md) |

## 3. 信任邊界

- **對外只有一個入口**：Cloudflare Access，只有使用者本人的 Google 帳號能通過。伺服器不開對外 port，服務只聽本機。
- **憑證不進程式**：client 與 plugin 不含任何密碼、權杖或 API key；Access 權杖由使用者自己登入取得，API key 放在使用者權限 600 的檔案。
- **opencode 不可信**：模型可能被程式碼或網頁裡的文字誤導。它在 worktree 以外的操作都要經過審核閘門，憑證位置一律拒絕。
- **送審內容不可信**：審核者沒有任何工具，請求內容只當資料判斷。

| 層 | 機制 | 擋下什麼 |
|---|---|---|
| 1 | Cloudflare Access + Google 登入 | 不在允許清單的人 |
| 2 | Tunnel，不開對外 port | 掃 port、直接打 IP |
| 3 | basalt 只聽 `127.0.0.1` | 區網內其他裝置 |
| 4 | basalt 要 API key | Access 設定出錯，或本機轉送 port 被其他程式使用 |
| 5 | `basalt-connect` 只綁 `127.0.0.1` | 區網內其他裝置借用已登入的通道 |
| 6 | 審核閘門 | opencode 在 worktree 以外的操作 |

## 4. 一次派工的流程

1. Claude Code 開 session 時，hook 讓本機轉送在背景跑起來，告訴 Claude 能不能派工。
2. Claude 寫好自足的 prompt，`basalt-dispatch start` 建立任務 worktree（可附 `--verify` 指定驗收指令，或以 `--queue --batch` 批次排隊），啟動帶審核閘門的 opencode；Claude 用背景執行掛 `wait`（或 `wait --batch`）。
3. opencode 經本機轉送、Cloudflare 呼叫 basalt 上的模型。
4. 閘門把 opencode 的操作分成拒絕、放行、送審。送審的先由小模型判斷，拿不定的叫醒 Claude，Claude 也拿不定時問使用者。
5. opencode 結束後 runner 獨立執行 `--verify`（若有指定），任務（或整批）結束時叫醒 Claude；Claude 看 diff 與驗收結果（必要時用 `check` 補跑測試），再套回主 checkout（不 commit）或丟棄。

## 5. 關鍵決定

| 決定 | 理由 |
|---|---|
| 對外只用 Cloudflare Tunnel + Access | 不開 port、不暴露家用 IP，登入交給 Google |
| 保留 basalt API key | Access 設定出錯時的最後防線 |
| 伺服器一次一個請求，派工端採單一執行位置（slot，`concurrency = 1`）搭配本地 FIFO 排隊，等使用者決定時釋放位置（上限 2） | 這台機器的 RAM 有限；讓正在呼叫伺服器的任務佔用唯一位置，專等使用者回答的任務釋放位置讓排隊任務繼續跑，兼顧伺服器負載與利用率 |
| 派工在獨立 worktree 進行，審查後才套回，不自動 commit | 不動使用者的 checkout；每個改動都先經 Claude 檢查 |
| 派工非同步：背景 `wait` 叫醒 Claude | Claude 不用輪詢；桌面 app 載入不了 channel 推送 |
| 審核分層：固定規則 → 小模型 → Claude → 使用者，送審不逾時 | 例行判斷便宜又快，少數難題才打擾 Claude 與使用者 |

## 6. 文件

| 文件 | 內容 |
|---|---|
| `SPEC.md`（本文件） | 目的、架構、信任邊界、流程、關鍵決定 |
| `spec/*.md` | 四個部分的規格，章節相同：目的與責任、介面、行為、安全考量、設定、驗收條件、限制、設計決定、已知問題 |
| [`docs/operations.md`](docs/operations.md) | 環境現況：硬體與版本、伺服器服務、效能、Cloudflare 後台設定、建置與安裝、驗證紀錄 |
| `SPEC-next.md` | 下一版要做的規格修改（有排定的修改時才存在） |

規則：

- `SPEC.md` 與 `spec/` 是目前實作的唯一參考，與程式不一致時視為錯誤。
- 寫進規格的，至少要符合一項：別的部分或使用者會依賴它；改它需要做決定；有測試在驗證它。其餘以程式碼為準。
- 下一版的修改先寫在 `SPEC-next.md`，實作並合併後才改 `SPEC.md` 與 `spec/`，再刪除 `SPEC-next.md`。
