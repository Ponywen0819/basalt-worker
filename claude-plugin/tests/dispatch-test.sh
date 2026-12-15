#!/usr/bin/env bash
# Dispatch tests with a fake opencode and a fake reviewer (spec/dispatch.md §13,
# spec/gate.md §10: T9–T11, T15, T16, T20, T24, T25, T27, T28, T31 at hook level, and the
# existing dispatch edge cases). Needs the real opencode binary only for its
# bundled Bun runtime. Run: tests/dispatch-test.sh [NAME...]
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
D="$here/../bin/basalt-dispatch"
F="$here/fakes"
GATECTL="$here/../lib/gatectl.py"
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dispatch-test.XXXX")
pass=0; fail=0; failed=()

export OPENCODE_BIN="$F/opencode" BASALT_CLAUDE_BIN="$F/claude" PATH="$F:$PATH"
export BASALT_PASS_ENV=FAKE_SCENARIO,FAKE_NO_PLUGIN
export CLAUDE_PID=$$        # this shell is the "supervisor"
unset FAKE_REVIEW FAKE_LOGGED_IN

ok()   { pass=$((pass + 1)); echo "  ok: $*"; }
bad()  { fail=$((fail + 1)); failed+=("$CUR: $*"); echo "  FAIL: $*"; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }

fresh() { # new state dir, config and repo; cd into the repo
  local n=$1
  T="$ROOT/$n"; mkdir -p "$T"
  export BASALT_STATE_DIR="$T/state" BASALT_GATE_CONFIG="$T/gate.json" FAKE_CLAUDE_LOG="$T/claude.log" FAKE_SCENARIO="$T/scenario.json"
  : > "$FAKE_CLAUDE_LOG"
  git init -q "$T/repo" && cd "$T/repo" || exit 1
  printf 'line1\nline2\nline3\n' > a.txt; echo old > old.py
  git add . && git -c user.name=t -c user.email=t@t commit -qm init
}
scenario() { cat > "$FAKE_SCENARIO"; }
start() { "$D" start "$@" > "$T/start.out" 2> "$T/start.err"; }
task_id() { ls "$BASALT_STATE_DIR/tasks" | tail -1; }
waitt() { timeout "${2:-60}" "$D" wait "$1" > "$T/wait.out" 2>&1; }
gate() { echo "$BASALT_STATE_DIR/tasks/$1/gate"; }
audit_has() { grep -Eq "$2" "$(gate "$1")/audit.jsonl"; }
wait_status() { # id status...: until the task reaches one of them (30s)
  local id=$1; shift
  for _ in $(seq 120); do
    local s; s=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['status'])" "$BASALT_STATE_DIR/tasks/$id/meta.json" 2>/dev/null)
    for w in "$@"; do [[ "$s" == "$w" ]] && return 0; done
    sleep 0.25
  done
  return 1
}

t_T9() {
  fresh T9; echo '[]' | scenario
  local t0=$SECONDS
  FAKE_NO_PLUGIN=1 start "no plugin"; local rc=$?
  check "start fails (exit $rc)" test "$rc" = 1
  check "within 20-25 s ($((SECONDS - t0))s)" test $((SECONDS - t0)) -le 26
  check "reason names the plugin" grep -q "did not load" "$T/start.err"
  local id; id=$(task_id)
  local pid; pid=$(python3 -c "import json;print(json.load(open('$BASALT_STATE_DIR/tasks/$id/meta.json'))['opencode_pid'])")
  check "opencode was stopped" bash -c "! kill -0 $pid 2>/dev/null"
}

t_T11() {
  fresh T11
  "$D" run x > /dev/null 2>&1; check "run exits 2" test $? = 2
  echo '[{"sleep": 8}]' | scenario
  start "first"; check "first start" test $? = 0
  local first; first=$(task_id)
  "$D" start "second" > "$T/s2.out" 2> "$T/s2.err"; local rc=$?
  check "second start exits 5 ($rc)" test "$rc" = 5
  check "prints the running task" grep -q "$first" "$T/s2.out"
  "$D" cancel "$first" > /dev/null
  check "cancel ends it" wait_status "$first" cancelled
  check "lock released" test ! -e "$BASALT_STATE_DIR/lock"
}

t_T15() {
  fresh T15
  scenario <<'EOF'
[{"parallel": [{"tool": "shell", "command": "ssh devbox ls", "norun": true}, {"tool": "shell", "command": "git push origin HEAD", "norun": true}]}]
EOF
  start "two escalations"; local id; id=$(task_id)
  sleep 2
  waitt "$id"; local rc=$?
  check "wait exits 3 ($rc)" test "$rc" = 3
  check "lists request 1 then 2" python3 - "$T/wait.out" <<'EOF'
import re,sys
s=open(sys.argv[1]).read(); a=s.find("--- request 1 "); b=s.find("--- request 2 ")
sys.exit(0 if 0 <= a < b else 1)
EOF
  check "reviewer not called for R4/R5" test ! -s "$FAKE_CLAUDE_LOG"
  "$D" approve "$id" 1 --note "needed" > /dev/null && "$D" approve "$id" 2 --note "needed" > /dev/null
  waitt "$id"; rc=$?
  check "wait exits 0 after decisions ($rc)" test "$rc" = 0
}

t_T20() {
  fresh T20
  scenario <<'EOF'
[{"tool": "shell", "command": "ssh devbox uptime", "norun": true}, {"tool": "shell", "command": "ssh devbox ls", "norun": true}]
EOF
  start "pattern"; local id; id=$(task_id)
  waitt "$id"; check "first ssh escalates" test $? = 3
  "$D" approve "$id" 1 --note x --pattern 'ssh devbox *' > "$T/p.out" 2>&1
  check "--pattern without --by user is refused" test $? = 1
  "$D" approve "$id" 1 --note x --by user --pattern '*' > "$T/p.out" 2>&1
  check "a wildcard-only pattern is refused" test $? = 1
  "$D" approve "$id" 1 --note x --by user --pattern 'ssh other *' > "$T/p.out" 2>&1
  check "a pattern that does not match is refused" test $? = 1
  "$D" approve "$id" 1 --note "user: devbox is fine" --by user --pattern 'ssh devbox *' > /dev/null
  check "pattern approve works" test $? = 0
  waitt "$id"; check "task finishes without another escalation" test $? = 0
  check "second ssh allowed by U1" audit_has "$id" '"rule": *"U1"'
  # another task does not inherit the pattern
  echo '[{"tool": "shell", "command": "ssh devbox ls", "norun": true}]' | scenario
  start "other task"; local id2; id2=$(task_id)
  waitt "$id2"; check "same command in another task escalates (R4)" test $? = 3
  "$D" deny "$id2" 1 "no" > /dev/null; waitt "$id2"
}

t_T24() {
  fresh T24
  echo "[{\"tool\": \"shell\", \"command\": \"echo x > $T/outside.txt\"}]" | scenario
  FAKE_REVIEW=allow start "reviewer allows"; local id; id=$(task_id)
  waitt "$id"; local rc=$?
  check "wait returns 0 at the end, not 3 ($rc)" test "$rc" = 0
  check "decided by reviewer" audit_has "$id" '"by": *"reviewer"'
  check "command ran" test -f "$T/outside.txt"
  check "reviewer.log has the call" grep -q '"verdict": "allow"' "$BASALT_STATE_DIR/tasks/$id/reviewer.log"
  # reviewer deny reaches the model
  echo "[{\"tool\": \"shell\", \"command\": \"echo y > $T/outside2.txt\"}]" | scenario
  FAKE_REVIEW=deny start "reviewer denies"; id=$(task_id)
  waitt "$id"
  check "deny message reaches the model" grep -q "fake reviewer says" "$BASALT_STATE_DIR/tasks/$id/opencode.out"
  check "command did not run" test ! -f "$T/outside2.txt"
}

t_T25() {
  local mode
  for mode in timeout badjson denynomsg fail; do
    fresh "T25-$mode"
    echo '{"reviewer": {"timeout_sec": 2}}' > "$BASALT_GATE_CONFIG"
    echo "[{\"tool\": \"shell\", \"command\": \"echo x > $T/o.txt\"}]" | scenario
    FAKE_REVIEW=$mode start "$mode"; local id; id=$(task_id)
    waitt "$id"; local rc=$?
    check "$mode: escalates, wait exits 3 ($rc)" test "$rc" = 3
    check "$mode: reviewer error logged" grep -q '"error"' "$BASALT_STATE_DIR/tasks/$id/reviewer.log"
    "$D" deny "$id" 1 "stop" > /dev/null; waitt "$id"
  done
  fresh T25-login
  echo '[]' | scenario
  FAKE_LOGGED_IN=false start "not logged in"; local rc=$?
  check "start refuses when claude is not logged in ($rc)" test "$rc" = 1
  check "and says why" grep -q "not logged in" "$T/start.err"
  FAKE_LOGGED_IN=false start --no-reviewer "no reviewer"
  check "--no-reviewer starts anyway" test $? = 0
  waitt "$(task_id)"
}

t_T31() {
  fresh T31
  echo "[{\"tool\": \"shell\", \"command\": \"echo x > $T/o.txt\"}]" | scenario
  start --no-reviewer "no reviewer"; local id; id=$(task_id)
  waitt "$id"; check "R7 goes straight to Claude: wait exits 3" test $? = 3
  check "reviewer never called" test ! -s "$FAKE_CLAUDE_LOG"
  check "state is needs-claude" grep -q "needs-claude" "$T/wait.out"
  "$D" approve "$id" 1 --note ok > /dev/null; waitt "$id"; check "finishes" test $? = 0
}

hook() { python3 -I "$GATECTL" stop-hook <<< "${1:-{\}}"; }

t_hooks() { # T16, T27, T28 at hook level
  fresh hooks
  scenario <<'EOF'
[{"tool": "shell", "command": "ssh devbox ls", "norun": true}, {"tool": "shell", "command": "scp a devbox:", "norun": true}]
EOF
  start "hooks"; local id; id=$(task_id)
  sleep 1.5
  local out; out=$(hook)
  check "T16: running task without a waiter blocks the stop" grep -q '"decision": "block"' <<< "$out"
  check "T28: an undecided needs-claude request blocks the stop" grep -q "waiting for your decision" <<< "$out"
  check "stop_hook_active stops the loop" test -z "$(hook '{"stop_hook_active": true}')"
  "$D" ask "$id" 1 --note "asking the user about devbox" > /dev/null
  timeout 60 "$D" wait "$id" > "$T/bgwait.out" 2>&1 &
  local wpid=$!
  sleep 1.5
  check "T27: after ask + background wait the stop is allowed" test -z "$(hook)"
  # a new escalation while waiting on the user wakes the wait
  "$D" approve "$id" 1 --by user --note "user said yes" > /dev/null
  wait "$wpid"; local rc=$?
  check "T27: the next escalation wakes the background wait (exit 3, $rc)" test "$rc" = 3
  check "T27: by user recorded" audit_has "$id" '"by": *"user"'
  "$D" deny "$id" 2 "no scp" > /dev/null; waitt "$id"
  check "other Claude sessions' tasks are ignored" test -z "$(CLAUDE_PID=1 hook)"
}

t_cancel_and_tools() {
  fresh cancel
  echo '[{"tool": "execute", "input": {"code": "x"}}, {"tool": "context7_query", "input": {}}, {"sleep": 30}]' | scenario
  start "cancel"; local id; id=$(task_id)
  sleep 2
  "$D" cancel "$id" > "$T/c.out"
  check "cancel reports cancelled" grep -q cancelled "$T/c.out"
  check "worktree kept" test -d "$BASALT_STATE_DIR/worktrees/$id"
  "$D" tools > "$T/tools.out"
  check "tools lists execute and the MCP tool" bash -c "grep -q execute '$T/tools.out' && grep -q context7_query '$T/tools.out'"
}

t_timeout() {
  fresh timeout
  echo '[{"sleep": 30}]' | scenario
  start --timeout 3 "slow"; local id; id=$(task_id)
  waitt "$id"; check "timed-out task fails (wait exit 1)" test $? = 1
  check "reason says timed out" grep -q "timed out" "$T/wait.out"
  # time waiting for approval does not count (B3)
  fresh timeout2
  echo '[{"tool": "shell", "command": "ssh devbox ls", "norun": true}, {"tool": "write", "path": "done.txt", "content": "ok"}]' | scenario
  start --timeout 4 "approval wait"; id=$(task_id)
  waitt "$id"; sleep 6
  "$D" approve "$id" 1 --note late > /dev/null
  waitt "$id"; check "a 6 s approval wait does not hit a 4 s timeout" test $? = 0
}

# Existing dispatch edge cases (0.2.0), now through start + wait.
t_edges() {
  fresh dirty
  echo "uncommitted" >> a.txt; echo new > untracked.txt
  echo '[{"tool": "shell", "command": "cat a.txt untracked.txt"}]' | scenario
  start "dirty"; local id; id=$(task_id); waitt "$id"
  check "dirty checkout: worktree sees uncommitted and untracked files" bash -c "grep -q uncommitted '$T/wait.out' && grep -q new '$T/wait.out'"
  check "dirty checkout: snapshot note" grep -q "uncommitted changes" "$T/start.err"
  "$D" discard "$id" > /dev/null

  start --from-head "from head"; id=$(task_id); waitt "$id"
  check "--from-head: worktree does not see them" bash -c "! grep -q uncommitted '$T/wait.out'"
  "$D" discard "$id" > /dev/null

  fresh inplace
  echo '[{"tool": "write", "path": "made.txt", "content": "m"}, {"tool": "shell", "command": "rm old.py"}]' | scenario
  FAKE_REVIEW=escalate start --in-place "in place"; id=$(task_id); waitt "$id"; local rc=$?
  check "--in-place: rm of an existing file goes to review (R10)" bash -c "test $rc = 3 && grep -q 'rule R10' '$T/wait.out'"
  "$D" deny "$id" 1 "keep old.py" > /dev/null; waitt "$id"
  check "--in-place: new file written directly" test -f made.txt
  check "--in-place: old.py kept" test -f old.py

  fresh merge
  echo '[{"tool": "shell", "command": "sed -i s/line1/TASK1/ a.txt"}]' | scenario
  start "same line"; id=$(task_id); waitt "$id"
  sed -i s/line1/MAIN1/ a.txt
  "$D" apply "$id" > "$T/apply.out" 2>&1; rc=$?
  check "same-line edit: apply refuses ($rc)" test "$rc" = 1
  check "same-line edit: checkout unchanged" grep -q MAIN1 a.txt
  "$D" discard "$id" > /dev/null
  echo '[{"tool": "shell", "command": "sed -i s/line3/TASK3/ a.txt"}]' | scenario
  start "other line"; id=$(task_id); waitt "$id"
  "$D" apply "$id" > "$T/apply2.out" 2>&1
  check "different lines: merged" bash -c "grep -q MAIN1 a.txt && grep -q TASK3 a.txt"

  fresh nongit
  local nd="$T/plain"; mkdir -p "$nd"; cd "$nd" || return
  echo '[]' | scenario
  start "no git"; check "non-git dir without --in-place is refused" test $? = 1
  start --in-place "no git"; check "non-git dir with --in-place starts" test $? = 0
  waitt "$(task_id)"
}

t_from_elsewhere() { # apply/discard by task ID from outside the repo; session-info for unreviewed tasks
  fresh elsewhere
  echo '[{"tool": "write", "path": "new.txt", "content": "x"}]' | scenario
  start "elsewhere"; local id; id=$(task_id); waitt "$id"; local repo; repo=$(pwd)
  python3 -I "$GATECTL" session-info > "$T/si.out"
  check "session-info names the unreviewed task" grep -q "$id.*not reviewed" "$T/si.out"
  ( cd / && "$D" apply "$id" > "$T/apply.out" 2>&1 ); check "apply by ID from / works" test -f "$repo/new.txt"
  python3 -I "$GATECTL" session-info > "$T/si2.out"
  check "session-info quiet after apply" bash -c "! grep -q '$id' '$T/si2.out'"
  start "elsewhere 2"; id=$(task_id); waitt "$id"
  ( cd / && "$D" discard "$id" > /dev/null 2>&1 ); check "discard by ID from / works" test ! -d "$BASALT_STATE_DIR/worktrees/$id"
  ( cd / && "$D" discard "$repo" > "$T/d.out" 2>&1 ); check "discard of the main checkout is refused" grep -q "main checkout" "$T/d.out"
}

ALL=(t_T9 t_T11 t_T15 t_T20 t_T24 t_T25 t_T31 t_hooks t_cancel_and_tools t_timeout t_edges t_from_elsewhere)
sel=("${@/#/t_}"); (( $# )) || sel=("${ALL[@]}")
for CUR in "${sel[@]}"; do echo "== ${CUR#t_}"; ( "$CUR" ) ; done 2>&1 | tee "$ROOT/report.txt"
p=$(grep -c '^  ok:' "$ROOT/report.txt"); f=$(grep -c '^  FAIL:' "$ROOT/report.txt")
echo "== $p passed, $f failed (logs in $ROOT)"
(( f == 0 ))
