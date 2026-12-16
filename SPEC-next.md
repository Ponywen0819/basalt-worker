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

- `gate.js` 的 git 分支：`remote`（不帶參數、只帶 `-v`／`--verbose`）、`remote get-url NAME`、`remote show NAME` 以外不放行；`worktree list` 放行。`remote add`／`remove`／`rename`／`set-url`、`worktree add`／`remove`／`prune` 維持 R5。

**測試**

- T40 補：`git remote`、`git remote -v`、`git remote get-url origin`、`git worktree list` → P2；`git remote add x y`、`git remote set-url origin z`、`git worktree add ../x` → R5。

**規格修改（合併時）**

- `spec/gate.md` §3.1：R5 的例外清單與 shell 白名單 git 列補上 `remote`／`remote -v`／`remote get-url`／`remote show` 與 `worktree list`。
