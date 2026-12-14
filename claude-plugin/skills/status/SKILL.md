---
name: status
description: Show the basalt connection status (Access login expiry, local forwarder, server health), running delegated tasks with their open requests, and any leftover opencode task worktrees.
disable-model-invocation: true
allowed-tools: Bash(basalt-dispatch status)
---

## Status

!`basalt-dispatch status 2>&1 || true`

Summarize the above for the user in a few lines: whether delegation works right
now, when the login expires, whether a task is running or waiting for an
answer, and whether any task worktrees are left over. If
the login is missing or expired, tell them to run `basalt-connect login` in a
terminal.
