---
name: delegate
description: Hand a well-scoped coding task to opencode, which runs Qwen4-35B-A3B on the user's private basalt server, in an isolated git worktree; then review the result and apply or discard it. Use when the user asks to delegate, offload or "send to opencode/basalt" a task, or asks you to split work so that a cheaper local model does the routine parts.
argument-hint: "[task description]"
allowed-tools: Bash(basalt-dispatch *)
---

# Delegating a task to opencode on basalt

You stay responsible for the result. opencode (Qwen4-35B-A3B, a 35B MoE model)
is fast and good at focused, well-specified changes, but it makes mistakes a
stronger model would not. Treat what it returns as a draft from a junior
colleague: review everything before it reaches the user's checkout.

The SessionStart context says whether delegation is available this session. If
it says unavailable (login needed, not installed), tell the user what to do
instead of trying.

## What to delegate

Good fits: one clear change with a way to check it.
- implement a function or small module against a stated interface, with tests
- write or extend tests for existing code
- mechanical refactors (rename, extract, move) with a test suite to run
- boilerplate, docs, type annotations, small bug fixes with a known cause

Keep for yourself: design decisions, ambiguous requirements, security-sensitive
code, changes spanning many files that must stay consistent, and anything the
user wants your own judgment on.

Only delegate what the user asked to delegate or clearly agreed to.

## How

1. **Write a self-contained prompt.** opencode does not see this conversation.
   Include: the goal, the files involved, the interface or behaviour expected,
   constraints (style, no new dependencies, do not touch X), and the exact
   command to verify (e.g. `python3 -m pytest tests/test_x.py`). Ask it to run
   that command and to end with a one-paragraph summary.

2. **Run it** from inside the repository. Pass the prompt on stdin:

   ```bash
   basalt-dispatch run --title "short title" <<'EOF'
   <the prompt>
   EOF
   ```

   - It works in a new git worktree that starts from the user's checkout as it
     is now, uncommitted changes and untracked files included (ignored files
     such as `.env` are not copied). Nothing needs committing first.
   - basalt handles one request at a time: dispatch one task at a time and wait
     for it. A second dispatch blocks until the first finishes.
   - A typical task takes 20 s to a few minutes. Use a Bash timeout of at least
     10 minutes (600000 ms); `--timeout SEC` caps opencode itself (default 1800).
   - Not a git repository: `--in-place` edits the current directory directly.
     Ask the user before using it.

3. **Review.** The output ends with the worktree path and the changed files.
   - `basalt-dispatch diff <worktree>` shows the full diff, new files included.
   - Read the diff yourself. Check it does what was asked and nothing else.
   - Run the tests or checks yourself in the worktree (`cd <worktree> && ...`);
     do not rely on opencode's own report that they passed.

4. **Decide.**
   - Good: `basalt-dispatch apply <worktree>` copies opencode's changes into
     the user's checkout (uncommitted, index untouched) and removes the
     worktree. If the user edited the same files meanwhile it merges file by
     file; on a conflict it changes nothing and keeps the worktree, and you
     merge the reviewed change by hand.
   - Small problems: fix them yourself after applying, or dispatch a follow-up
     with precise instructions.
   - Wrong or messy: `basalt-dispatch discard <worktree>` and either redo the
     prompt with clearer instructions or do the task yourself.

5. **Report** to the user: what was delegated, what you checked, what you
   changed after review, and that the changes are uncommitted.

`basalt-dispatch list` shows leftover task worktrees; discard ones you no
longer need.

## Troubleshooting

- `login needed` / exit 2 from basalt-connect: the user must run
  `basalt-connect login` in a terminal (it opens a browser). You cannot do it.
- Slow first reply or 503: the server may still be loading the model (about a
  minute after a restart). `basalt-dispatch status` shows `loaded`.
- opencode's step-by-step progress is in the log file named in the output.
