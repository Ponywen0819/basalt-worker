# basalt plugin for Claude Code

With this plugin, Claude Code can hand well-scoped coding tasks to
[opencode](https://opencode.ai). opencode runs Qwen4-35B-A3B on the private
basalt server. Each task runs in its own git worktree. Claude reviews the diff,
runs the checks itself, and then applies or discards the change. Claude remains
responsible for the result.

```
Claude Code ── basalt-dispatch run ──> opencode run --worktree --model basalt/Qwen4-35B-A3B
                                          │ http://127.0.0.1:18080/v1
                                          ▼
                                      basalt-connect → Cloudflare Access → Tunnel → basalt
```

## What it contains

| Part | What it does |
|---|---|
| SessionStart hook | Runs `basalt-connect ensure` so the forwarder is up, and tells Claude whether delegation is available. It never blocks startup. If you need to log in, it shows a message. |
| `basalt:delegate` skill | Tells Claude when to delegate, how to write the prompt, and how to review, apply or discard the result. |
| `/basalt:status` | Shows your login expiry, the forwarder, server health and leftover task worktrees. |
| `bin/basalt-dispatch` | The script Claude uses: `run`, `diff`, `apply`, `discard`, `list`, `status`. |

The plugin contains no credentials, and it does not change your opencode config.

## Requirements

1. `basalt-connect` in PATH (or `~/.local/bin`), logged in (`basalt-connect login`).
   See `client/README.md`.
2. opencode 2.x in PATH (or `~/.opencode/bin`), with the basalt provider
   configured as in `client/opencode.example.json`.
3. git. Tasks run in a worktree of the current repository.
4. bash. On Windows, Claude Code runs Bash through Git for Windows.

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

Start a new session afterwards. The hook runs at startup.

## Using it

Ask Claude something like "let opencode add tests for `parse_date`" or "delegate
the rename to basalt". Claude writes a self-contained prompt and runs
`basalt-dispatch run`. It reviews the worktree, runs the tests, and applies the
change if it is good. Applied changes are left uncommitted.

## Limits

- basalt handles one request at a time. `basalt-dispatch` runs one task at a
  time and waits for any task already running.
- The worktree starts from `HEAD`, so opencode does not see uncommitted changes.
- opencode runs with `--auto`, which approves its own tool calls unless your
  opencode config denies them. Its shell commands run as you, outside the
  worktree's protection. To block risky commands, add `deny` rules under
  `permissions` in your opencode config, for example:
  ```json
  "permissions": [
    { "action": "shell", "resource": "git push *", "effect": "deny" },
    { "action": "shell", "resource": "rm -rf *", "effect": "deny" }
  ]
  ```
- Logs of each task are in the plugin data folder (the path is printed after each run).
