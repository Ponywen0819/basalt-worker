# basalt plugin for Claude Code

With this plugin, Claude Code can hand well-scoped coding tasks to
[opencode](https://opencode.ai). opencode runs Qwen4-35B-A3B on the private
basalt server. Each task runs in its own git worktree behind an approval gate.
Claude reviews the diff, runs the checks itself, and then applies or discards
the change. Claude remains responsible for the result.

```
Claude Code ── basalt-dispatch start / wait ──> runner ──> opencode run (task worktree, gate plugin)
                                                  │              │ http://127.0.0.1:18080/v1
                          reviewer: claude -p ◄───┘              ▼
                          (Haiku 5.5, no tools)              basalt-connect → Cloudflare Access → Tunnel → basalt
```

## The approval gate (0.3.0)

opencode works freely inside the task worktree. Anything that reaches outside
it is classified by fixed rules inside opencode (the gate plugin):

| Result | Examples | Who decides |
|---|---|---|
| Always refused | reading `~/.ssh`, `~/.aws`, the repo's `secrets/`; writing git hooks, basalt's own state or `~/.config/basalt/`; tools not enabled in `gate.json` (Code Mode `execute`, MCP tools by default) | nobody: refused at once |
| Allowed | reading and writing in the worktree; `pytest`, `go test`, `git diff`, `pip install`, `curl` downloads | the rules |
| Paused for review | writing outside the worktree, unknown commands (`make`), `bash -c`, uploads (`curl -T`), commands mentioning `.ssh`/`secrets/` | the reviewer model; if unsure, Claude; if Claude is unsure, you |
| Paused, always for Claude | `ssh`/`scp`, `git push`/`config`/`reset --hard`, `sudo`/`kill`/`systemctl`, global installs | Claude, or you |

The reviewer is a separate `claude -p` call with Claude Haiku 5.5 and no tools.
It uses your Claude Code CLI login (and your plan's usage). Requests it cannot
decide, and any reviewer error, go to Claude. Claude is woken only for those
and when the task ends. A paused request waits as long as it takes; it is
refused only if the Claude Code session that started the task is gone.

Every tool call blocked, every request reviewed and every decision is written
to the task's audit log (`basalt-dispatch log TASK`).

The gate is an alarm, not a sandbox: programs that are allowed to run (tests,
scripts, package installers) are not watched inside. Isolation is planned for a
later version.

## What it contains

| Part | What it does |
|---|---|
| SessionStart hook | Runs `basalt-connect ensure` so the forwarder is up, and tells Claude whether delegation is available and whether tasks from an earlier session are still waiting. It never blocks startup. |
| Stop hook | Before Claude ends a turn, checks that every running task it started is being waited on and that no request is left undecided. |
| `basalt:delegate` skill | Tells Claude when to delegate, how to write the prompt, how to handle paused requests, and how to review, apply or discard the result. |
| `/basalt:status` | Shows your login expiry, the forwarder, server health, running tasks and leftover worktrees. |
| `bin/basalt-dispatch` | The script Claude uses: `start`, `wait`, `pending`, `approve`, `deny`, `ask`, `cancel`, `log`, `tools`, `diff`, `apply`, `discard`, `list`, `status`. |
| `opencode/gate.js` | The gate plugin. It is loaded only into the opencode that `basalt-dispatch` starts, never into your own opencode sessions. |
| `reviewer/prompt.md` | The reviewer's instructions. |

The plugin contains no credentials, and it does not change your opencode config.

## Requirements

1. `basalt-connect` in PATH (or `~/.local/bin`), logged in (`basalt-connect login`).
   See `client/README.md`.
2. opencode 2.x in PATH (or `~/.opencode/bin`), with the basalt provider
   configured as in `client/opencode.example.json`.
3. The Claude Code CLI (`claude`) in PATH or `~/.local/bin`, logged in
   (`claude auth login`), for the reviewer. Without it, start tasks with
   `--no-reviewer`: every paused request then goes to Claude.
4. git and python3 (3.8 or later). bash: on Windows, Claude Code runs Bash through Git for Windows.

## Install

This repository is also a plugin marketplace (`.claude-plugin/marketplace.json`).

- **Claude desktop app (Code tab):**
  1. Click **+** next to the prompt box, then **Add plugins** (or **Plugins → Browse plugins**).
  2. Add the marketplace from this folder's path.
  3. Install **basalt**.
- **Terminal:**
  ```
  claude plugin marketplace add /path/to/basalt-worker
  claude plugin install basalt@basalt-worker
  ```
  To update after pulling: `claude plugin marketplace update basalt-worker`, then
  `claude plugin update basalt@basalt-worker`.

Start a new session afterwards. The hooks load at startup.

## Configuration: `~/.config/basalt/gate.json`

Optional. Without it these defaults apply:

```json
{
  "tools": {
    "read": "allow", "write": "allow", "edit": "allow", "shell": "allow",
    "glob": "allow", "grep": "allow", "webfetch": "allow", "subagent": "allow",
    "execute": "deny"
  },
  "reviewer": { "model": "claude-haiku-5-5", "timeout_sec": 60 }
}
```

- `tools` lists every opencode tool a delegated task may use: `allow`, `review`
  (each call waits for a decision) or `deny`. Names may use `*`, for example
  `"context7_*": "allow"` for an MCP server's tools. A tool that is not listed
  is refused. `basalt-dispatch tools` shows which tools were refused lately.
- The file is copied into each task when it starts; editing it does not change
  a running task. opencode cannot write to it.
- Your own opencode plugins are not loaded into delegated tasks.

## Using it

Ask Claude something like "let opencode add tests for `parse_date`" or "delegate
the rename to basalt". Claude writes a self-contained prompt, runs
`basalt-dispatch start` and waits in the background. If a request needs you,
Claude asks in the conversation; answer there. When the task ends, Claude
reviews the worktree, runs the tests, and applies the change if it is good.
Applied changes are left uncommitted.

## Limits

- basalt handles one request at a time, so `basalt-dispatch` runs one task at a
  time: a second `start` exits with code 5 and names the running task. A task
  waiting for your answer keeps that slot.
- The task worktree is a copy of your checkout as it is when the task starts,
  uncommitted and untracked files included, but not files your `.gitignore`
  excludes. If those are needed (a `.env`, built dependencies), the task cannot
  see them. `--from-head` starts from `HEAD` instead.
- `apply` writes only opencode's changes and leaves your index alone. If you
  edited the same lines while the task ran, it changes nothing and keeps the
  worktree so the change can be merged by hand.
- State lives in `~/.cache/basalt-dispatch/` (`BASALT_STATE_DIR`): `worktrees/`
  and `tasks/<id>/` with the audit log, reviewer log and opencode output. Task
  folders are removed 7 days after the task ends and its worktree is gone.
- The reviewer costs one Haiku call per reviewed request, counted against your
  Claude plan. Rules that come up often can be avoided by asking opencode to
  stay inside the worktree.

## Tests

```
tests/run-gate-tests.sh     # gate rules and request flow (Bun inside opencode)
tests/dispatch-test.sh      # dispatch with a fake opencode and a fake reviewer
```
