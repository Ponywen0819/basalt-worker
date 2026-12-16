#!/usr/bin/env bash
# Dispatch tests with a fake opencode and a fake reviewer (spec/dispatch.md §6,
# spec/gate.md §6: T9–T11, T15, T16, T20, T24, T25, T27, T28, T31 at hook level, and the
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
if [[ -z "${FAKE_REAL_OPENCODE:-}" ]]; then
  if [[ -x "$HOME/.opencode/bin/opencode" ]]; then export FAKE_REAL_OPENCODE="$HOME/.opencode/bin/opencode"
  elif command -v bun >/dev/null 2>&1; then export FAKE_REAL_OPENCODE=$(command -v bun)
  elif [[ -x "$HOME/.bun/bin/bun" ]]; then export FAKE_REAL_OPENCODE="$HOME/.bun/bin/bun"
  fi
fi
export BASALT_PASS_ENV=FAKE_SCENARIO,FAKE_NO_PLUGIN,FAKE_REAL_OPENCODE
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
  echo '[{"tool": "shell", "command": "sed s/line1/TASK1/ a.txt > a.txt.tmp && mv a.txt.tmp a.txt"}]' | scenario
  start "same line"; id=$(task_id); waitt "$id"
  sed s/line1/MAIN1/ a.txt > a.txt.tmp && mv a.txt.tmp a.txt
  "$D" apply "$id" > "$T/apply.out" 2>&1; rc=$?
  check "same-line edit: apply refuses ($rc)" test "$rc" = 1
  check "same-line edit: checkout unchanged" grep -q MAIN1 a.txt
  "$D" discard "$id" > /dev/null
  echo '[{"tool": "shell", "command": "sed s/line3/TASK3/ a.txt > a.txt.tmp && mv a.txt.tmp a.txt"}]' | scenario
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

t_extra_credentials() {
  fresh extra_creds
  echo '[]' | scenario
  local h1="$T/home1"
  mkdir -p "$h1/.config/opencode"
  cat > "$h1/.config/opencode/opencode.json" <<'EOF'
{
  // comment with {file:~/ignored-line-comment}
  /* block with {file:~/ignored-block-comment} */
  "provider": {
    "basalt": {
      "options": {
        "apiKey": "{file:~/secrets/tilde-key}",
        "headers": {
          "X-Dollar": "Bearer {file:$HOME/secrets/dollar-key}",
          "X-Brace": "{file:${HOME}/secrets/brace-key}",
          "X-Rel": "{file:../basalt-connect/rel-key}",
          "X-Dup": "{file:$HOME/secrets/tilde-key}",
        },
      },
    },
  },
}
EOF
  HOME="$h1" start "with opencode.json"; check "launch with JSONC opencode.json succeeds" test $? = 0
  local id1; id1=$(task_id); waitt "$id1"
  check "extra-credentials.json extracted, expanded, resolved, deduplicated" python3 - "$(gate "$id1")/extra-credentials.json" "$h1" <<'EOF'
import json, pathlib, sys
got = json.load(open(sys.argv[1]))
h = pathlib.Path(sys.argv[2])
expected = [
    str((h / "secrets/tilde-key").resolve()),
    str((h / "secrets/dollar-key").resolve()),
    str((h / "secrets/brace-key").resolve()),
    str((h / ".config/basalt-connect/rel-key").resolve()),
]
assert isinstance(got, list), got
assert got == expected, f"got={got!r} expected={expected!r}"
EOF

  local h2="$T/home_absent"
  mkdir -p "$h2"
  HOME="$h2" start "absent opencode.json"; check "launch without opencode.json succeeds" test $? = 0
  local id2; id2=$(task_id); waitt "$id2"
  check "absent opencode.json writes []" python3 -c "import json,sys; assert json.load(open(sys.argv[1])) == []" "$(gate "$id2")/extra-credentials.json"

  local h3="$T/home_invalid"
  mkdir -p "$h3/.config/opencode"
  printf '{not valid json' > "$h3/.config/opencode/opencode.json"
  HOME="$h3" start "invalid opencode.json"; check "launch with invalid opencode.json succeeds" test $? = 0
  local id3; id3=$(task_id); waitt "$id3"
  check "invalid opencode.json writes []" python3 -c "import json,sys; assert json.load(open(sys.argv[1])) == []" "$(gate "$id3")/extra-credentials.json"
}

t_T37() {
  fresh T37
  scenario <<'EOF'
[{"tool": "shell", "command": "git config core.hooksPath .githooks", "norun": true}]
EOF
  start "t37 task1"; local id1; id1=$(task_id)
  waitt "$id1"; check "task1 shell R5 escalates (exit 3)" test $? = 3
  # Ensure pending/1.json carries segments (pre-0.3.1 gate.js compat; preserved if gate.js already wrote it).
  python3 - "$(gate "$id1")/pending/1.json" <<'EOF'
import json, sys
p = sys.argv[1]
req = json.load(open(p))
if not req.get("segments"):
    req["segments"] = [{"cwd": req.get("workdir", ""), "words": ["git", "config", "core.hooksPath", ".githooks"], "redirs": []}]
    with open(p, "w") as f:
        json.dump(req, f)
EOF
  "$D" approve "$id1" 1 --note "allow hooksPath" > /dev/null
  check "approve succeeds" test $? = 0
  check "approved-segments.json written with exact schema" python3 - "$(gate "$id1")/approved-segments.json" "$(gate "$id1")/pending/1.json" <<'EOF'
import json, sys
cache = json.load(open(sys.argv[1]))
req = json.load(open(sys.argv[2]))
assert isinstance(cache, dict) and isinstance(cache.get("segments"), list), cache
assert cache["segments"] == req["segments"], f"cache={cache!r} req={req['segments']!r}"
EOF
  waitt "$id1"; check "task1 finishes (exit 0)" test $? = 0

  # Deduplication + R8 exclusion on synthetic pending requests in task1
  python3 - "$(gate "$id1")" <<'EOF'
import json, pathlib, sys
g = pathlib.Path(sys.argv[1])
first = json.load(open(g / "approved-segments.json"))["segments"][0]
# Duplicate segment request (#2)
(g / "pending/2.json").write_text(json.dumps({"seq": 2, "action": "shell", "rule": "R5", "workdir": first["cwd"], "segments": [first]}))
(g / "review/2.json").write_text(json.dumps({"verdict": "escalate", "reason": "R5"}))
# R8 request (#3) should never be cached even if segments were present
(g / "pending/3.json").write_text(json.dumps({"seq": 3, "action": "shell", "rule": "R8", "workdir": first["cwd"], "segments": [{"cwd": first["cwd"], "words": ["bash", "-c", "ls"], "redirs": []}]}))
(g / "review/3.json").write_text(json.dumps({"verdict": "escalate", "reason": "R8"}))
EOF
  "$D" approve "$id1" 2 --by user --note "dup segment" > /dev/null
  "$D" approve "$id1" 3 --note "r8 once" > /dev/null
  check "deduplicates segments and skips R8" python3 - "$(gate "$id1")/approved-segments.json" <<'EOF'
import json, sys
segs = json.load(open(sys.argv[1]))["segments"]
assert len(segs) == 1, segs
EOF

  # Second task must NOT inherit task1's approved-segments.json
  start "t37 task2"; local id2; id2=$(task_id)
  waitt "$id2"; check "task2 escalates (does not inherit task1 segments)" test $? = 3
  check "task2 has no approved-segments.json" test ! -e "$(gate "$id2")/approved-segments.json"
  "$D" deny "$id2" 1 "no" > /dev/null; waitt "$id2"

  # Reviewer allow must NOT write approved-segments.json
  echo "[{\"tool\": \"shell\", \"command\": \"echo x > $T/rev-allow.txt\"}]" | scenario
  FAKE_REVIEW=allow start "t37 reviewer"; local id3; id3=$(task_id)
  waitt "$id3"; check "reviewer allow finishes (exit 0)" test $? = 0
  check "reviewer allow does not write approved-segments.json" test ! -e "$(gate "$id3")/approved-segments.json"
}

t_summary_truncation() {
  fresh summary_trunc
  python3 -c 'print("HEAD_MARKER"); print("\n".join("line-%02d-" % i + "x" * 45 for i in range(60))); print("TAIL_MARKER")' > big.txt
  echo '[{"tool": "shell", "command": "cat big.txt"}]' | scenario
  start "long output"; local id; id=$(task_id)
  waitt "$id"; check "task finishes (exit 0)" test $? = 0
  check "summary truncates opencode.out to <= 1200 chars keeping tail" python3 - "$T/wait.out" <<'EOF'
import sys
s = open(sys.argv[1]).read()
start = s.index("=== opencode's answer:\n") + len("=== opencode's answer:\n")
end = s.index("\n--- changed files:", start)
ans = s[start:end]
assert 0 < len(ans) <= 1200, f"len={len(ans)}"
assert "TAIL_MARKER" in ans, "missing TAIL_MARKER"
assert "HEAD_MARKER" not in ans, "HEAD_MARKER should be truncated"
EOF
  "$D" log "$id" > "$T/log.out"
  check "log retains full output (both HEAD_MARKER and TAIL_MARKER)" python3 - "$T/log.out" <<'EOF'
import sys
s = open(sys.argv[1]).read()
assert "HEAD_MARKER" in s and "TAIL_MARKER" in s, "log missing markers"
EOF
}

t_T38() {
  fresh T38
  cat > test_mod.py <<'EOF'
import unittest, mod
class T(unittest.TestCase):
    def test_val(self):
        self.assertEqual(mod.VAL, 42)
EOF
  git add test_mod.py && git -c user.name=t -c user.email=t@t commit -qm add_test

  # --verify passes
  echo '[{"tool": "write", "path": "mod.py", "content": "VAL = 42\n"}]' | scenario
  start --verify "python3 -m unittest test_mod.py" "good mod"; check "start --verify (pass) succeeds" test $? = 0
  local id1; id1=$(awk '/^task:/{print $2}' "$T/start.out")
  waitt "$id1"; check "wait exits 0 when verify passes" test $? = 0
  check "summary reports verify: PASSED (exit 0)" grep -q "=== verify: PASSED (exit 0)" "$T/wait.out"
  check "summary includes verify tail (OK)" grep -q "^OK$" "$T/wait.out"
  check "verify.log created" test -f "$BASALT_STATE_DIR/tasks/$id1/verify.log"
  check "meta records verify_exit=0" python3 -c "import json,sys; m=json.load(open(sys.argv[1])); assert m['verify_exit'] == 0" "$BASALT_STATE_DIR/tasks/$id1/meta.json"
  "$D" log "$id1" > "$T/log1.out"
  check "log includes verify PASSED" grep -q "=== verify: PASSED (exit 0)" "$T/log1.out"

  # --verify fails (opencode exits 0, verify exits 1)
  echo '[{"tool": "write", "path": "mod.py", "content": "VAL = 99\n"}]' | scenario
  start --verify "python3 -m unittest test_mod.py" "bad mod"; check "start --verify (fail) succeeds" test $? = 0
  local id2; id2=$(awk '/^task:/{print $2}' "$T/start.out")
  waitt "$id2"; check "wait exits 0 when opencode succeeded despite verify fail" test $? = 0
  check "summary clearly reports verify: FAILED (exit 1)" grep -q "=== verify: FAILED (exit 1)" "$T/wait.out"
  check "summary includes assertion failure tail" grep -q "AssertionError: 99 != 42" "$T/wait.out"
  check "meta keeps status=done and verify_exit=1" python3 -c "import json,sys; m=json.load(open(sys.argv[1])); assert m['status']=='done' and m['verify_exit']==1" "$BASALT_STATE_DIR/tasks/$id2/meta.json"
  check "worktree preserved after verify failure" test -d "$BASALT_STATE_DIR/worktrees/$id2"

  # --verify timeout
  echo '[]' | scenario
  BASALT_VERIFY_TIMEOUT=2 start --verify "sleep 10" "slow verify"; check "start --verify (timeout) succeeds" test $? = 0
  local id3; id3=$(awk '/^task:/{print $2}' "$T/start.out")
  waitt "$id3"; check "wait exits 0 after verify timeout" test $? = 0
  check "summary reports verify timeout (exit 124)" grep -q "=== verify: FAILED (exit 124).*timed out" "$T/wait.out"

  # basalt-dispatch check TASK|WORKTREE -- CMD [ARGS...]
  "$D" check "$id1" -- python3 -m unittest test_mod.py > "$T/chk1.out" 2>&1
  check "check by task ID returns 0 on passing worktree" test $? = 0
  "$D" check "$id2" -- python3 -m unittest test_mod.py > "$T/chk2.out" 2>&1
  check "check by task ID returns 1 on failing worktree" test $? = 1
  local wt1="$BASALT_STATE_DIR/worktrees/$id1"
  "$D" check "$wt1" -- "test -f mod.py && grep -q 42 mod.py" > "$T/chk3.out" 2>&1
  check "check by worktree path with shell string returns 0" test $? = 0
  "$D" check "$T/repo" -- true > "$T/chk_main.out" 2>&1
  check "check refuses main checkout (exit 1)" test $? = 1
  check "check error names main checkout" grep -q "main checkout" "$T/chk_main.out"

  # Batch where all tasks are done and 1 fails --verify -> headline reports '1 verify failed' and exit 0
  echo '[{"tool": "write", "path": "mod.py", "content": "VAL = 42\n"}]' > "$T/bv_pass.json"
  echo '[{"tool": "write", "path": "mod.py", "content": "VAL = 99\n"}]' > "$T/bv_fail.json"
  FAKE_SCENARIO="$T/bv_pass.json" start --queue --batch bv1 --verify "python3 -m unittest test_mod.py" "bv pass"
  FAKE_SCENARIO="$T/bv_fail.json" start --queue --batch bv1 --verify "python3 -m unittest test_mod.py" "bv fail"
  timeout 60 "$D" wait --batch bv1 > "$T/bv1.out" 2>&1; local brc=$?
  check "batch with 1 verify failure exits 0 when all tasks done ($brc)" test "$brc" = 0
  check "batch headline reports 1 verify failed" grep -q "=== batch bv1: 2/2 done (1 verify failed), 0 failed, 0 cancelled" "$T/bv1.out"
}

t_T39() {
  fresh T39
  # Part A: 3 queued tasks in batch b1 — strict concurrency=1, task 2 fails, task 3 still finishes
  echo '[{"tool": "write", "path": "f1.txt", "content": "one\n"}, {"sleep": 3.5}]' > "$T/s1.json"
  echo '[{"tool": "write", "path": "f2.txt", "content": "two\n"}, {"sleep": 0.5}, {"exit": 2}]' > "$T/s2.json"
  echo '[{"tool": "write", "path": "f3.txt", "content": "three\n"}, {"sleep": 0.5}]' > "$T/s3.json"

  FAKE_SCENARIO="$T/s1.json" start --queue --batch b1 "batch task 1"; check "b1 task 1 started" test $? = 0
  local id1; id1=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/s2.json" start --queue --batch b1 "batch task 2"; check "b1 task 2 queued" test $? = 0
  local id2; id2=$(awk '/^task:/{print $2}' "$T/start.out")
  check "task 2 printed status: queued" grep -q "^status: *queued" "$T/start.out"
  FAKE_SCENARIO="$T/s3.json" start --queue --batch b1 "batch task 3"; check "b1 task 3 queued" test $? = 0
  local id3; id3=$(awk '/^task:/{print $2}' "$T/start.out")

  # Stop hook blocks when queued tasks have no waiter, merging reminders per batch; session-info & status report queued
  local h_out; h_out=$(hook)
  check "Stop hook blocks without batch waiter" grep -q '"decision": "block"' <<< "$h_out"
  check "Stop hook merges 3 unwatched batch tasks into one wait --batch hint" python3 - "$h_out" "$id1" "$id2" "$id3" <<'EOF'
import json, sys
d = json.loads(sys.argv[1])
reason = d.get("reason", "")
assert reason.count("wait --batch b1") == 1, f"expected 1 wait --batch b1, got: {reason!r}"
for tid in sys.argv[2:]:
    assert tid in reason, f"missing {tid} in {reason!r}"
EOF
  check "session-info lists queued tasks" grep -q "is queued" <<< "$(python3 -I "$GATECTL" session-info)"
  check "status lists queued tasks" grep -q "queued" <<< "$("$D" status)"

  timeout 90 "$D" wait --batch b1 > "$T/b1.out" 2>&1 &
  local wpid=$!
  sleep 0.7
  check "Stop hook allows stop while wait --batch is attached" test -z "$(hook)"

  # Sample concurrent live opencode processes while batch runs
  local max_conc=0
  while kill -0 "$wpid" 2>/dev/null; do
    local c
    c=$(python3 - "$BASALT_STATE_DIR/tasks" "$id1" "$id2" "$id3" <<'EOF'
import json, os, pathlib, sys
base = pathlib.Path(sys.argv[1])
alive = 0
for tid in sys.argv[2:]:
    p = base / tid / "meta.json"
    if not p.exists(): continue
    m = json.load(open(p))
    pid = m.get("opencode_pid")
    if pid and m.get("status") not in ("done", "failed", "cancelled"):
        try:
            os.kill(int(pid), 0)
            alive += 1
        except OSError:
            pass
print(alive)
EOF
)
    (( c > max_conc )) && max_conc=$c
    sleep 0.2
  done
  wait "$wpid"; local rc=$?
  check "strict concurrency=1 observed (max=$max_conc)" test "$max_conc" -le 1
  check "wait --batch b1 exits 1 when 1 of 3 tasks failed ($rc)" test "$rc" = 1
  check "batch summary header shows 2/3 done, 1 failed" grep -q "batch b1: 2/3 done, 1 failed, 0 cancelled" "$T/b1.out"
  check "batch summary includes all 3 tasks" bash -c "grep -q '$id1' '$T/b1.out' && grep -q '$id2' '$T/b1.out' && grep -q '$id3' '$T/b1.out'"
  check "task 1 done, task 2 failed, task 3 done" python3 - "$BASALT_STATE_DIR/tasks" "$id1" "$id2" "$id3" <<'EOF'
import json, pathlib, sys
base = pathlib.Path(sys.argv[1])
m1 = json.load(open(base / sys.argv[2] / "meta.json"))
m2 = json.load(open(base / sys.argv[3] / "meta.json"))
m3 = json.load(open(base / sys.argv[4] / "meta.json"))
assert m1["status"] == "done", m1
assert m2["status"] == "failed", m2
assert m3["status"] == "done", m3
EOF
  check "task 3 produced its file despite task 2 failure" test -f "$BASALT_STATE_DIR/worktrees/$id3/f3.txt"
  check "queued task 2 running time excludes task 1 run time and shows queued seconds" python3 - "$T/b1.out" "$id2" "$BASALT_STATE_DIR/tasks/$id2/meta.json" <<'EOF'
import json, re, sys
txt = open(sys.argv[1]).read()
tid = sys.argv[2]
m = json.load(open(sys.argv[3]))
assert m.get("run_started_epoch") is not None, m
assert m["run_started_epoch"] - m["started_epoch"] >= 2.0, m
idx = txt.index(f"=== task {tid}:")
chunk = txt[idx:idx + 400]
mm = re.search(r"=== (\d+)s running \((\d+)s queued\), (\d+)s waiting for approvals", chunk)
assert mm, f"timing line not found in:\n{chunk}"
run_sec, queued_sec = int(mm.group(1)), int(mm.group(2))
assert queued_sec >= 2, f"expected queued_sec >= 2, got {queued_sec} ({chunk!r})"
assert run_sec < queued_sec, f"expected run_sec ({run_sec}) < queued_sec ({queued_sec}) ({chunk!r})"
EOF

  # Part B: needs-claude wakes wait --batch with exit 3, queued tasks do NOT start during waiting-approval, cancel queued task
  echo '[{"tool": "shell", "command": "ssh devbox ls", "norun": true}]' > "$T/sa.json"
  echo '[{"tool": "write", "path": "fb.txt", "content": "b\n"}]' > "$T/sb.json"
  echo '[{"tool": "write", "path": "fc.txt", "content": "c\n"}]' > "$T/sc.json"
  FAKE_SCENARIO="$T/sa.json" start --queue --batch b2 "escalate task"
  local idA; idA=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/sb.json" start --queue --batch b2 "to cancel"
  local idB; idB=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/sc.json" start --queue --batch b2 "after cancel"
  local idC; idC=$(awk '/^task:/{print $2}' "$T/start.out")

  timeout 60 "$D" wait --batch b2 > "$T/b2_esc.out" 2>&1; rc=$?
  check "wait --batch b2 wakes on needs-claude with exit 3 ($rc)" test "$rc" = 3
  check "escalation output identifies task A and request 1" bash -c "grep -q 'task $idA' '$T/b2_esc.out' && grep -q -- '--- request 1 ' '$T/b2_esc.out'"
  check "queued tasks stay queued while task A is waiting-approval" python3 - "$BASALT_STATE_DIR/tasks" "$idB" "$idC" <<'EOF'
import json, pathlib, sys
base = pathlib.Path(sys.argv[1])
assert json.load(open(base / sys.argv[2] / "meta.json"))["status"] == "queued"
assert json.load(open(base / sys.argv[3] / "meta.json"))["status"] == "queued"
EOF

  "$D" cancel "$idB" > "$T/cancel_q.out"
  check "cancel on queued task reports cancelled" grep -q "cancelled" "$T/cancel_q.out"
  check "cancelled queued task worktree kept" test -d "$BASALT_STATE_DIR/worktrees/$idB"
  check "cancelled queued task removed from queue.json" python3 - "$BASALT_STATE_DIR/queue.json" "$idB" <<'EOF'
import json, sys
q = json.load(open(sys.argv[1]))
assert sys.argv[2] not in q, q
EOF

  "$D" approve "$idA" 1 --note "ok" > /dev/null
  timeout 60 "$D" wait --batch b2 > "$T/b2_done.out" 2>&1; rc=$?
  check "wait --batch b2 exits 1 (2 done, 1 cancelled) ($rc)" test "$rc" = 1
  check "batch b2 summary shows 2/3 done, 0 failed, 1 cancelled" grep -q "batch b2: 2/3 done, 0 failed, 1 cancelled" "$T/b2_done.out"
  check "task C ran and created fc.txt" test -f "$BASALT_STATE_DIR/worktrees/$idC/fc.txt"
  check "cancelled task B never ran (no fb.txt)" test ! -f "$BASALT_STATE_DIR/worktrees/$idB/fb.txt"

  # Part C: dead-runner recovery + explicit multi-task wait TASK1 TASK2
  echo '[{"sleep": 30}]' > "$T/sx.json"
  echo '[{"tool": "write", "path": "fy.txt", "content": "recovered\n"}]' > "$T/sy.json"
  FAKE_SCENARIO="$T/sx.json" start --queue "will die"
  local idX; idX=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/sy.json" start --queue "should recover"
  local idY; idY=$(awk '/^task:/{print $2}' "$T/start.out")
  local rpid; rpid=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['runner_pid'])" "$BASALT_STATE_DIR/tasks/$idX/meta.json")
  kill -9 "$rpid" 2>/dev/null || true
  timeout 60 "$D" wait "$idX" "$idY" > "$T/rec.out" 2>&1; rc=$?
  check "explicit multi-task wait recovers dead runner and finishes ($rc)" test "$rc" = 1
  check "dead task marked failed and queued task Y completed" python3 - "$BASALT_STATE_DIR/tasks" "$idX" "$idY" <<'EOF'
import json, pathlib, sys
base = pathlib.Path(sys.argv[1])
assert json.load(open(base / sys.argv[2] / "meta.json"))["status"] == "failed"
assert json.load(open(base / sys.argv[3] / "meta.json"))["status"] == "done"
EOF
  check "recovered task Y produced fy.txt" test -f "$BASALT_STATE_DIR/worktrees/$idY/fy.txt"
}

t_T41() {
  fresh T41

  # Part 1: needs-claude keeps slot; ask -> waiting-user (slot released) starts B; approve resumes A; user wait reported
  echo '[{"tool": "shell", "command": "ssh devbox ls", "norun": true}, {"tool": "write", "path": "a1.txt", "content": "A1\n"}]' > "$T/a1.json"
  echo '[{"sleep": 2.0}, {"tool": "write", "path": "b1.txt", "content": "B1\n"}]' > "$T/b1.json"
  FAKE_SCENARIO="$T/a1.json" start --queue --batch bu1 "user wait A"
  local idA; idA=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/b1.json" start --queue --batch bu1 "queued B"
  local idB; idB=$(awk '/^task:/{print $2}' "$T/start.out")

  timeout 60 "$D" wait --batch bu1 > "$T/bu1_esc.out" 2>&1; local rc=$?
  check "wait --batch bu1 wakes on A needs-claude (exit 3, $rc)" test "$rc" = 3
  sleep 1
  check "B stays queued while A is needs-claude" python3 -c "import json,sys; assert json.load(open(sys.argv[1]))['status']=='queued'" "$BASALT_STATE_DIR/tasks/$idB/meta.json"

  "$D" ask "$idA" 1 --note "ask user about ssh" > /dev/null
  check "A enters waiting-user after ask" wait_status "$idA" waiting-user
  check "B starts immediately once A releases slot" wait_status "$idB" starting running done
  local st1; st1=$("$D" status)
  check "status shows A as waiting-user (slot released)" grep -q "$idA: waiting-user (slot released)" <<< "$st1"
  check "A meta has slot_released=True" python3 -c "import json,sys; m=json.load(open(sys.argv[1])); assert m['status']=='waiting-user' and m['slot_released'] is True" "$BASALT_STATE_DIR/tasks/$idA/meta.json"

  sleep 1.5
  "$D" approve "$idA" 1 --by user --note "user ok" > /dev/null
  timeout 60 "$D" wait --batch bu1 > "$T/bu1_done.out" 2>&1; rc=$?
  check "wait --batch bu1 exits 0 when A and B both finish ($rc)" test "$rc" = 0
  check "bu1 batch summary shows 2/2 done" grep -q "=== batch bu1: 2/2 done, 0 failed, 0 cancelled" "$T/bu1_done.out"
  check "A and B both produced outputs" bash -c "test -f '$BASALT_STATE_DIR/worktrees/$idA/a1.txt' && test -f '$BASALT_STATE_DIR/worktrees/$idB/b1.txt'"
  check "A summary reports user wait time" python3 - "$T/bu1_done.out" "$idA" "$BASALT_STATE_DIR/tasks/$idA/meta.json" <<'EOF'
import json, re, sys
txt = open(sys.argv[1]).read()
tid = sys.argv[2]
m = json.load(open(sys.argv[3]))
assert m.get("user_wait_sec", 0) >= 1, m
idx = txt.index(f"=== task {tid}:")
chunk = txt[idx:idx + 400]
assert re.search(r"\([1-9]\d*s waiting for user\)", chunk), f"missing user wait in:\n{chunk}"
EOF

  # Non-queued start succeeds when only task is waiting-user (slot released), and A re-acquires free lock on resume
  echo '[{"tool": "shell", "command": "ssh devbox uptime", "norun": true}, {"sleep": 1.5}]' > "$T/s_free.json"
  echo '[{"tool": "write", "path": "nq.txt", "content": "nq\n"}]' > "$T/s_nq.json"
  FAKE_SCENARIO="$T/s_free.json" start "slot release solo"
  local idS; idS=$(awk '/^task:/{print $2}' "$T/start.out")
  waitt "$idS"; check "solo task escalates (exit 3)" test $? = 3
  "$D" ask "$idS" 1 --note "ask user" > /dev/null
  check "solo task enters waiting-user" wait_status "$idS" waiting-user
  check "lock removed when slot released and queue empty" test ! -e "$BASALT_STATE_DIR/lock"
  FAKE_SCENARIO="$T/s_nq.json" start "non-queued takes free slot"; rc=$?
  check "non-queued start succeeds while solo task is waiting-user ($rc)" test "$rc" = 0
  local idN; idN=$(awk '/^task:/{print $2}' "$T/start.out")
  waitt "$idN"; check "non-queued task finishes" test $? = 0
  "$D" approve "$idS" 1 --by user --note "go" > /dev/null
  sleep 0.8
  check "resumed solo task re-acquires free execution slot" python3 - "$BASALT_STATE_DIR/lock/owner.json" "$idS" "$BASALT_STATE_DIR/tasks/$idS/meta.json" <<'EOF'
import json, pathlib, sys
m = json.load(open(sys.argv[3]))
if m["status"] not in ("done", "failed", "cancelled"):
    o = json.load(open(sys.argv[1]))
    assert o.get("id") == sys.argv[2], f"expected lock owner {sys.argv[2]}, got {o}"
EOF
  waitt "$idS"; check "solo task finishes after resume" test $? = 0

  # Part 2: Cap = 2 test (A, B, C, D queued)
  echo '[{"tool": "shell", "command": "ssh host-a ls", "norun": true}, {"tool": "write", "path": "ca.txt", "content": "a\n"}]' > "$T/ca.json"
  echo '[{"tool": "shell", "command": "ssh host-b ls", "norun": true}, {"tool": "write", "path": "cb.txt", "content": "b\n"}]' > "$T/cb.json"
  echo '[{"tool": "shell", "command": "ssh host-c ls", "norun": true}, {"tool": "write", "path": "cc.txt", "content": "c\n"}]' > "$T/cc.json"
  echo '[{"tool": "write", "path": "cd.txt", "content": "d\n"}]' > "$T/cd.json"
  FAKE_SCENARIO="$T/ca.json" start --queue --batch bcap "cap A"; local cA; cA=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/cb.json" start --queue --batch bcap "cap B"; local cB; cB=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/cc.json" start --queue --batch bcap "cap C"; local cC; cC=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/cd.json" start --queue --batch bcap "cap D"; local cD; cD=$(awk '/^task:/{print $2}' "$T/start.out")

  timeout 60 "$D" wait --batch bcap > "$T/cap1.out" 2>&1; check "cap A escalates (exit 3)" test $? = 3
  "$D" ask "$cA" 1 --note "ask A" > /dev/null
  timeout 60 "$D" wait --batch bcap > "$T/cap2.out" 2>&1; check "cap B starts and escalates (exit 3)" test $? = 3
  "$D" ask "$cB" 1 --note "ask B" > /dev/null
  timeout 60 "$D" wait --batch bcap > "$T/cap3.out" 2>&1; check "cap C starts and escalates (exit 3)" test $? = 3
  "$D" ask "$cC" 1 --note "ask C" > /dev/null
  check "cap C enters waiting-user" wait_status "$cC" waiting-user
  sleep 1.2
  local st_cap; st_cap=$("$D" status)
  check "cap=2: A is waiting-user (slot released)" grep -q "$cA: waiting-user (slot released)" <<< "$st_cap"
  check "cap=2: B is waiting-user (slot released)" grep -q "$cB: waiting-user (slot released)" <<< "$st_cap"
  check "cap=2: C is waiting-user (holding slot)" grep -q "$cC: waiting-user (holding slot)" <<< "$st_cap"
  check "cap=2: D stays queued while cap=2 reached" python3 -c "import json,sys; assert json.load(open(sys.argv[1]))['status']=='queued'" "$BASALT_STATE_DIR/tasks/$cD/meta.json"
  check "cap=2: lock still owned by C" python3 -c "import json,sys; assert json.load(open(sys.argv[1]))['id']==sys.argv[2]" "$BASALT_STATE_DIR/lock/owner.json" "$cC"

  # Approve A -> cap drops below 2 -> C automatically releases slot and D starts and finishes
  "$D" approve "$cA" 1 --by user --note "ok A" > /dev/null
  check "cap=2: D automatically starts and finishes once A leaves waiting-user" wait_status "$cD" done
  check "cap=2: C switched to waiting-user (slot released)" python3 -c "import json,sys; m=json.load(open(sys.argv[1])); assert m['status']=='waiting-user' and m['slot_released'] is True" "$BASALT_STATE_DIR/tasks/$cC/meta.json"
  "$D" approve "$cB" 1 --by user --note "ok B" > /dev/null
  "$D" approve "$cC" 1 --by user --note "ok C" > /dev/null
  timeout 60 "$D" wait --batch bcap > "$T/cap_done.out" 2>&1; rc=$?
  check "cap=2: all 4 tasks finish cleanly ($rc)" test "$rc" = 0
  check "cap=2: batch summary shows 4/4 done" grep -q "=== batch bcap: 4/4 done, 0 failed, 0 cancelled" "$T/cap_done.out"
  check "cap=2: all 4 files created" bash -c "test -f '$BASALT_STATE_DIR/worktrees/$cA/ca.txt' && test -f '$BASALT_STATE_DIR/worktrees/$cB/cb.txt' && test -f '$BASALT_STATE_DIR/worktrees/$cC/cc.txt' && test -f '$BASALT_STATE_DIR/worktrees/$cD/cd.txt'"

  # Part 3: Resumed task A finishing while B still holds slot must NOT release B's lock or prematurely start C
  echo '[{"tool": "shell", "command": "ssh host-ra ls", "norun": true}, {"tool": "write", "path": "ra.txt", "content": "ra\n"}]' > "$T/ra.json"
  echo '[{"sleep": 5.0}, {"tool": "write", "path": "rb.txt", "content": "rb\n"}]' > "$T/rb.json"
  echo '[{"tool": "write", "path": "rc.txt", "content": "rc\n"}]' > "$T/rc.json"
  FAKE_SCENARIO="$T/ra.json" start --queue --batch bres "res A"; local rA; rA=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/rb.json" start --queue --batch bres "res B"; local rB; rB=$(awk '/^task:/{print $2}' "$T/start.out")
  FAKE_SCENARIO="$T/rc.json" start --queue --batch bres "res C"; local rC; rC=$(awk '/^task:/{print $2}' "$T/start.out")

  timeout 60 "$D" wait --batch bres > "$T/res1.out" 2>&1; check "res A escalates (exit 3)" test $? = 3
  "$D" ask "$rA" 1 --note "ask rA" > /dev/null
  check "res B starts running" wait_status "$rB" running
  "$D" approve "$rA" 1 --by user --note "ok rA" > /dev/null
  check "res A finishes while B is still running" wait_status "$rA" done
  check "B still running, still owns lock, and C stays queued after A finishes" python3 - "$BASALT_STATE_DIR" "$rB" "$rC" <<'EOF'
import json, pathlib, sys
st = pathlib.Path(sys.argv[1])
rB, rC = sys.argv[2], sys.argv[3]
mB = json.load(open(st / "tasks" / rB / "meta.json"))
mC = json.load(open(st / "tasks" / rC / "meta.json"))
o = json.load(open(st / "lock" / "owner.json"))
assert mB["status"] == "running", f"B not running: {mB}"
assert o.get("id") == rB, f"lock corrupted! owner={o}, expected {rB}"
assert mC["status"] == "queued", f"C prematurely started: {mC}"
EOF
  timeout 60 "$D" wait --batch bres > "$T/res_done.out" 2>&1; rc=$?
  check "bres finishes 3/3 done ($rc)" test "$rc" = 0
  check "bres created all 3 files" bash -c "test -f '$BASALT_STATE_DIR/worktrees/$rA/ra.txt' && test -f '$BASALT_STATE_DIR/worktrees/$rB/rb.txt' && test -f '$BASALT_STATE_DIR/worktrees/$rC/rc.txt'"
}

ALL=(t_T9 t_T11 t_T15 t_T20 t_T24 t_T25 t_T31 t_hooks t_cancel_and_tools t_timeout t_edges t_from_elsewhere t_extra_credentials t_T37 t_summary_truncation t_T38 t_T39 t_T41)
sel=("${@/#/t_}"); (( $# )) || sel=("${ALL[@]}")
for CUR in "${sel[@]}"; do echo "== ${CUR#t_}"; ( "$CUR" ) ; done 2>&1 | tee "$ROOT/report.txt"
p=$(grep -c '^  ok:' "$ROOT/report.txt"); f=$(grep -c '^  FAIL:' "$ROOT/report.txt")
echo "== $p passed, $f failed (logs in $ROOT)"
(( f == 0 ))
