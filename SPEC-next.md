# 下一版規格變更（plugin 0.4.1）

這份文件記錄下一版要做的修改。`SPEC.md` 與 `spec/` 描述目前的實作，在這一版實作完成並合併之前不動它們。合併時，把下面的「規格修改」寫進 `SPEC.md` 與 `spec/`，再刪除這份文件。

基準：`develop` 分支、plugin 0.4.0。來源：`ledgerline` 的 `TRIAL-LOG.md` 實驗 5 之後的測試。狀態：**測試進行中，尚未實作**；全部測完後一次修正。

## 1. H2 誤判含變數的重導向目標

**現象**

- 實驗 6：opencode 在 `/tmp/opencode` 下測試 hook，指令為 `d=$(mktemp -d /tmp/opencode/hooktest.XXXXXX); … > "$d/long"; …`，被 **H2 直接拒絕**。
- 預期：指令含 `$( )`，應依 R8 交給審核者，或依實際目標判斷。

**原因**

- `gate.js` 的 `resolvePath` 把 `"$d/long"` 當成相對路徑，以 `workdir`（任務 worktree）為基準解析，標記 `variable`。
- 任務 worktree 位於 `$STATE_DIR/worktrees/` 之下，屬於 H2 保護範圍（`ctx.protected`）。
- `inScope` 對含變數的路徑一律回傳 false，`isProtected = anyUnder(protected) && !inScope` 因此成立 → H2。
- 結果：任何寫到 `"$變數/…"` 的重導向（以及 `cp`、`mv` 等寫入目標）都被硬性拒絕，H 規則無法核准。

**實作修改**

- `claude-plugin/opencode/gate.js`：
  - 含變數的路徑不以 `workdir` 為基準解析後拿去比對 H1／H2；只在變數之前的字面前綴是絕對路徑（或 `~`、`$HOME`）時，用該前綴比對 H1／H2。
  - 其餘含變數的寫入目標改設 R7（範圍外寫入，送審），整行若含 `$( )` 仍同時符合 R8。
- H1 的「任何可能是路徑的字都檢查」維持不變（只放寬 H2 的誤判，不放寬憑證保護）。

**測試**

- `claude-plugin/tests/gate.test.js` 新增 T40：
  - `d=$(mktemp -d /tmp/opencode/x.XXXX); echo a > "$d/f"` → 不是 H2；結果為送審（R8）。
  - `echo a > "$X/f"`、`cp a "$OUT/"` → R7 送審，不是 H2。
  - `echo a > "$HOME/.config/basalt/gate.json"`、`echo a > ~/.cache/basalt-dispatch/tasks/x/gate/decisions/1.json` → 仍是 H2。
  - `cat "$HOME/.ssh/id_ed25519"` → 仍是 H1。

**規格修改（合併時）**

- `spec/gate.md` §3.1「判斷方式」：補一句「含變數的路徑只用字面前綴比對 H1／H2；無法確定時依 R7／R8 送審，不硬性拒絕」。
- `spec/gate.md` §6：加入 T40。

## 2. shell 白名單加入 `sh -n`／`bash -n`

**現象**

- 實驗 6：`sh -n .githooks/commit-msg && python3 -m unittest …` 落到 R13，由審核者放行（4 秒）。`-n` 只做語法檢查，不執行。

**實作修改**

- `gate.js`：`sh`／`bash`／`dash`／`zsh` 只帶 `-n`（可與檔案參數併用、檔案在範圍內）時視為白名單段落；帶 `-c` 或其他參數維持原規則（R8 等）。

**測試**

- T40 補：`sh -n .githooks/commit-msg`、`bash -n scripts/a.sh` → P2；`sh -n -c "x"`、`sh script.sh` → 不放行。

**規格修改（合併時）**

- `spec/gate.md` §3.1 shell 白名單「建置與測試」加入 `sh -n`／`bash -n`。

## 3. R5 唯讀放寬補上 `remote` 與 `worktree list`

**現象**

- 第二輪測試 t2：`git remote -v` 仍被 R5 升級給 Claude。0.3.1 只放寬了 `config` 的讀取與 `clean` 的預演。

**實作修改**

- `gate.js` 的 git 分支放行：`remote`（不帶參數，或只帶 `-v`／`--verbose`）、`remote get-url NAME`、`remote show NAME`、`worktree list`。`remote add`／`remove`／`rename`／`set-url`、`worktree add`／`remove`／`prune` 維持 R5。

**測試**

- T40 補：`git remote`、`git remote -v`、`git remote get-url origin`、`git worktree list` → P2；`git remote add x y`、`git remote set-url origin z`、`git worktree add ../x` → R5。

**規格修改（合併時）**

- `spec/gate.md` §3.1：R5 的例外清單與 shell 白名單 git 列補上 `remote`／`remote -v`／`remote get-url`／`remote show` 與 `worktree list`。

## 4. 排隊任務的耗時要分開「排隊」與「執行」

**現象**

- 第二輪測試：佇列中的任務在摘要裡顯示「101s／119s／137s in total」，但 opencode 實際各只跑十幾到二十幾秒；`started_epoch` 是派工（排隊）時間，不是開始執行的時間。

**實作修改**

- `gatectl.py`：排隊任務另記 `run_started_epoch`（runner 真正啟動 opencode 的時間）；`summary()` 顯示「N s running (M s queued), K s waiting for approvals」。

**測試**

- `dispatch-test.sh` T39 補：佇列第 2 個任務的 `running` 秒數不含第 1 個任務的執行時間。

**規格修改（合併時）**

- `spec/dispatch.md` §3.4 摘要內容：耗時拆成排隊、執行、等待審核。

## 5. 任務等使用者決定時，佇列繼續推進（已決定：選項 B）

**現象**

- 第二輪測試 t2 等使用者決定時（約 60 秒），後面的 t3–t5 全部停住。這符合 0.4.0 規格（`waiting-approval` 時不啟動下一個任務）。
- 但等待中的 opencode 不呼叫伺服器，伺服器閒置；使用者可能很久才回覆。

**決定**（使用者，2026-12-16）：選 B，盡量讓伺服器保持忙碌。

**實作修改**

- `gatectl.py` runner／佇列：
  - 「佔用執行位置」的定義改成「正在呼叫伺服器的任務」。任務只剩 `needs-user` 請求（已被 `ask` 標記、等使用者回答）時，釋放執行位置，啟動下一個 `queued` 任務；`needs-claude`、`pending`（審核者處理中）仍佔位置，因為 Claude 通常幾秒內決定。
  - 被釋放的任務在請求得到決定後恢復執行，不重新排隊；此時可能短暫有 2 個 opencode 同時呼叫伺服器，由 basalt 端自然排隊（一次處理一個請求）。
  - 同時存在的 opencode 行程上限：1 個執行中 ＋ 任意數量等使用者的任務。為免失控，等使用者的任務最多 2 個；達上限時不再釋放位置。
  - 一次性鎖（`concurrency = 1`）改為「執行位置」鎖；`status` 顯示等使用者的任務為 `waiting-user (slot released)`。
- `wait --batch`：釋放位置不改變叫醒條件；`needs-claude` 仍以 3 叫醒，全部結束才回傳摘要。
- 摘要的耗時（第 4 項）把「等使用者」的時間另列。

**測試**

- `dispatch-test.sh` T39 補（T41）：佇列 A、B 兩題，A 觸發請求並被 `ask` 成 `needs-user` → B 立即開始；之後 `approve A` → A 恢復並完成；B 完成；`wait --batch` 回報兩題。A 只有 `needs-claude` 時 B 不開始。等使用者達 2 題時第 3 題不因此提前開始。

**規格修改（合併時）**

- `spec/dispatch.md` §3.1：狀態機加 `waiting-user`；「嚴格單線排隊」改寫為「一個執行位置」，說明 `needs-user` 釋放位置與上限 2。
- `spec/dispatch.md` §6 T39 的「任意時刻最多 1 個 opencode 執行」改為「任意時刻最多 1 個未等使用者的 opencode」；加入 T41。
- `SPEC.md` 設計決定表中「伺服器端一次執行一個任務」一列同步改寫。

## 6. 批次標題要顯示驗收失敗

**現象**

- 第三輪測試：t2 的 `--verify` 逾時（`verify: FAILED (exit 124)`），但批次第一行是 `batch b7: 3/3 done, 0 failed, 0 cancelled`，`wait --batch` 以 0 結束。符合目前規格（全部 `done` 就回傳 0），但只看標題或結束碼會漏掉驗收失敗。

**實作修改**

- `gatectl.py` 批次摘要標題加上驗收統計：`batch b7: 3/3 done (1 verify failed), 0 failed, 0 cancelled`。
- 結束碼不變（避免和「任務失敗」混淆），在 `spec/dispatch.md` 寫明：驗收結果只看摘要。

**測試**

- `dispatch-test.sh` T38 補：批次中一題驗收失敗，標題含 `1 verify failed`，結束碼 0。

## 7. Stop hook 的提示要依批次合併

**現象**

- 同一批 3 個任務都沒人 `wait` 時，Stop hook 的理由把同一句 `run 'basalt-dispatch wait --batch b7'` 重複 3 次。

**實作修改**

- `cmd_stop_hook`：沒人等待的任務依 `batch` 合併成一句（列出任務 ID），沒有批次的任務照舊逐一列出。

**測試**

- `dispatch-test.sh` T39 補：批次 3 題無人等待時，理由只含一次 `wait --batch`。

## 已確認符合規格（第二輪測試，不需修改）

- `--verify` 失敗：摘要顯示 `verify: FAILED (exit 3)` 與輸出尾段；整批其餘任務繼續；`wait --batch` 以 1 結束。
- `check TASK -- CMD`：在 worktree 內執行並回傳結束碼。
- `deny`：拒絕訊息原樣傳給 opencode，它照指示跳過並在總結說明；遠端沒有被加入。
- `approve --by user --pattern 'git config ledgerline.*'`：同任務後續兩個指令由 U1 直接放行。
- H1：`ls ~/.config/basalt-connect/` 被拒，opencode 沒有嘗試繞過。
- `cancel` 排隊中的任務：狀態 `cancelled`，從未啟動。
- 套用衝突：第二個改同一處的任務套用時回報 `conflict: DESIGN.md`，主 checkout 不變，worktree 與 patch 保留。
- `--verify` 逾時（`BASALT_VERIFY_TIMEOUT=15`，驗收指令 `sleep 120`）：15 秒後結束，記為 `verify: FAILED (exit 124) (verify timed out after 15s)`，任務仍為 `done`，worktree 保留。
- H1 額外憑證：`opencode.json` 的 `{file:…}` 指到另一個 repo 的 `secrets/basalt-api-key`，任務在 `ledgerline` 裡用 `wc -c` 讀它、或先建 symlink 再讀，都被 H1 拒絕，symlink 沒有建立。
- Stop hook：有任務沒人等待時擋下並給出 `wait --batch` 指令；`stop_hook_active` 時不擋。
- SessionStart hook（直接執行 `session-start.sh` 模擬新 session）：列出執行中、排隊中、已結束未審查的任務。
- 大 diff（547 行）交給乾淨上下文的審查子代理，主對話只收結論與缺陷清單。
