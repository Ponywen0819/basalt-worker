# 0.3.0 approval gate: issues found during implementation

Recorded while implementing and testing the approval-gate spec
(https://claude.ai/artifact/AiW9Q7kMSuMqSYwK7axJuZ, rev 40). To be handled in
the next version unless marked as done here.

## Spec gaps found

1. **H2 and the task worktree.** Task worktrees live in `$STATE_DIR/worktrees/`,
   so "H2 protects all of `$STATE_DIR`" would refuse every write in the
   worktree itself. Implemented: H2 protects `$STATE_DIR` except the task's
   own worktree. The spec text should say so.
2. **The basalt API key outside basalt-worker.** H1 covers the main
   checkout's `secrets/`. When the task's repository is another project, the
   key file that `~/.config/opencode/opencode.json` points to
   (`basalt-worker/secrets/basalt-api-key`) is not covered. opencode already
   holds the key in memory, so the risk is low; add the paths named in
   `{file:...}` of the opencode config to H1.
3. **Two reviews for one write outside the worktree.** opencode asks for
   `external_directory` first and then `edit`; both pause (R1, then R2). P6
   only lets later *reads* through. Consider letting an allowed
   `external_directory` also cover the `edit` that the same tool call makes.

## Implementation notes

4. **Reviewer isolation.** `claude -p` runs with `--tools ""`,
   `--strict-mcp-config`, `--setting-sources ""`, `--disable-slash-commands`,
   `--no-session-persistence`, a replaced system prompt, an empty working
   directory and no `CLAUDE*`/`MCP_*` environment. Verified (T32): only the
   `StructuredOutput` tool, no MCP servers, no user plugins or hooks, no session
   file. Six built-in Claude Code plugins still load; `--bare` would drop them
   but also disables OAuth login, so it cannot be used with a Pro/Max login.
5. **Environment passed to opencode (B1).** Kept: PATH, HOME, locale, TMPDIR,
   XDG_*, proxies, language toolchain variables. Dropped: everything from
   Claude Code (`CLAUDE*`, messaging socket and token), `SSH_AUTH_SOCK`, API
   keys. An approved `ssh` therefore cannot use the agent.
6. **Whitelist variants.** `pip3`, `python3.X` and `python -m pip install` are
   treated like `pip install`; `npm i` like `npm install`.
7. **Supervisor detection.** `CLAUDE_PID` when set; otherwise the nearest
   parent process named `claude`. The terminal CLI (2.1.346) also sets
   `CLAUDE_PID` for its Bash tool (checked with `claude -p`), so both clients
   use the same path. Windows is not tested.

## Found in the real runs (fixed in 0.3.0)

8. **apply / discard by task ID from outside the repository** failed ("is not
   a worktree of basalt-worker") because the main checkout was taken from the
   current directory. diff/apply/discard now work from the repository that
   owns the worktree. Regression test: `dispatch-test.sh from_elsewhere`.
9. **Finished tasks that were never reviewed** were not reported to a new
   session. SessionStart now names them (with the worktree path) as well as
   running tasks and requests waiting for the user.
10. **`__pycache__` in the task diff.** opencode's test runs left `.pyc`
    files that `apply` copied into the checkout. opencode now runs with
    `PYTHONDONTWRITEBYTECODE=1`.
11. **`python3 -m unittest` went to the reviewer (R13)** on every run. P2 now
    accepts `python -m unittest` and harmless leading flags (`-B`, `-u`, ...).

12. **Deny messages could look like prompt injection to the model.** In
    T30 the model relayed the deny text but flagged it as "an instruction
    embedded in the tool's output" (it still obeyed in T13). Deny messages now
    start with "denied by the basalt gate (RULE, decided by WHO). Instruction
    from the supervisor: ...".

## Found in the real runs (for the next version)

13. **Claude cannot run tests inside the worktree without permission
    prompts.** The worktree is under `~/.cache/basalt-dispatch/worktrees/`,
    outside the Claude Code session's working directories, so
    `cd <worktree> && pytest` asks for approval (and is refused in headless
    mode). In T14 Claude applied first and ran the tests in the checkout.
    Options: a `basalt-dispatch check TASK -- CMD` that runs the check in the
    worktree, or put worktrees under the repository (`.git/basalt-worktrees/`).
14. **`--by user` for a command the user asked for in their own message.**
    In T14 the user's request contained the exact `ssh` command; Claude
    approved the R4 request itself and recorded it `--by user` without asking.
    Reasonable, but the skill should say explicitly whether a request the user
    already spelled out may be approved this way.
15. **The Stop hook's block is shown as "stop hook problem"** in the Claude
    Code UI, although it is the intended reminder. Check whether a different
    output form (exit 2 with stderr, or `additionalContext`) shows better.
16. **Parallel tool calls.** The model may issue several gated calls at once
    (T30: two `glob` calls in one step). They queue in SEQ order and are all
    listed in one wake-up; this works, but each one still waits for its own
    decision.
