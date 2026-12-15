#!/usr/bin/env bash
# SessionStart hook (spec/dispatch.md §3.6): run `basalt-connect ensure` so the local
# forwarder is up, and tell Claude whether delegation to opencode is available.
#
# Never fails the session: always exits 0. Plain stdout becomes context for
# Claude; when the user has to act (login, install) we print a JSON object with
# a systemMessage for the user as well.

set -u

find_tool() { # name, extra candidate paths...
  local name=$1; shift
  if command -v "$name" >/dev/null 2>&1; then command -v "$name"; return 0; fi
  local p
  for p in "$@"; do
    [[ -x "$p" ]] && { echo "$p"; return 0; }
  done
  return 1
}

json_escape() { # minimal JSON string escaping for our fixed messages
  local s=${1//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  printf '%s' "$s"
}

tell_both() { # context for Claude, message for the user
  printf '{"systemMessage":"%s","hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' \
    "$(json_escape "$1")" "$(json_escape "$2")"
  exit 0
}

bc=$(find_tool basalt-connect "$HOME/.local/bin/basalt-connect" "$HOME/bin/basalt-connect" /usr/local/bin/basalt-connect) || \
  tell_both "basalt plugin: basalt-connect is not installed or not in PATH, so tasks cannot be delegated to opencode." \
            "basalt delegation is unavailable this session: basalt-connect is not installed. Do not use basalt-dispatch."

oc=$(find_tool opencode "$HOME/.opencode/bin/opencode" "$HOME/.local/bin/opencode") || \
  tell_both "basalt plugin: opencode is not installed or not in PATH, so tasks cannot be delegated." \
            "basalt delegation is unavailable this session: opencode is not installed. Do not use basalt-dispatch."

out=$("$bc" ensure 2>&1)
rc=$?
case $rc in
  0)
    echo "basalt delegation is available (${out##*$'\n'}). Use the basalt:delegate skill to hand well-scoped tasks to opencode (Qwen4-35B-A3B); review its worktree before applying."
    # B7: tasks left from an earlier session, and requests waiting for the user
    python3 -I "$(dirname "$0")/../lib/gatectl.py" session-info 2>/dev/null || true
    ;;
  2)
    tell_both "basalt plugin: Access login needed. Run 'basalt-connect login' in a terminal, then start a new session or run /basalt:status." \
              "basalt delegation is unavailable until the user runs 'basalt-connect login'. Do not use basalt-dispatch; mention this if the user asks to delegate."
    ;;
  *)
    tell_both "basalt plugin: could not start the forwarder (exit $rc): ${out}" \
              "basalt delegation is unavailable this session (basalt-connect ensure failed with exit $rc). Do not use basalt-dispatch."
    ;;
esac
exit 0
