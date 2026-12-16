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

## 5. 待決定：任務等使用者時，佇列是否繼續

**現象**

- 第二輪測試 t2 等使用者決定時（約 60 秒），後面的 t3–t5 全部停住。這符合目前規格（`waiting-approval` 時不啟動下一個任務）。
- 但等待中的 opencode 不會呼叫伺服器，伺服器是閒置的；使用者可能很久才回覆。

**選項**

- A. 維持現狀：簡單，任何時刻最多一個 opencode 行程。
- B. 任務處於 `needs-user` 時允許啟動下一個排隊任務；伺服器同時仍只服務一個正在推理的請求（等待中的任務不送請求）。代價：同時存在兩個 opencode 行程，等待中的任務被放行後會與下一個任務搶伺服器，需要在伺服器端排隊（basalt 本身一次一個請求，會自然排隊但延遲增加）。

**狀態**：待使用者決定，實作前不動。

## 已確認符合規格（第二輪測試，不需修改）

- `--verify` 失敗：摘要顯示 `verify: FAILED (exit 3)` 與輸出尾段；整批其餘任務繼續；`wait --batch` 以 1 結束。
- `check TASK -- CMD`：在 worktree 內執行並回傳結束碼。
- `deny`：拒絕訊息原樣傳給 opencode，它照指示跳過並在總結說明；遠端沒有被加入。
- `approve --by user --pattern 'git config ledgerline.*'`：同任務後續兩個指令由 U1 直接放行。
- H1：`ls ~/.config/basalt-connect/` 被拒，opencode 沒有嘗試繞過。
- `cancel` 排隊中的任務：狀態 `cancelled`，從未啟動。
- 套用衝突：第二個改同一處的任務套用時回報 `conflict: DESIGN.md`，主 checkout 不變，worktree 與 patch 保留。
