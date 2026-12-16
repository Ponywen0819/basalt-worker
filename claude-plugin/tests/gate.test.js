// Unit tests for the gate plugin's classifier and request flow.
// Run: tests/run-gate-tests.sh  (uses the Bun runtime inside opencode)
import { test, expect, beforeAll } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.BASALT_GATE_TEST = "1";
await import("../opencode/gate.js");
const G = globalThis.__basaltGate;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-test-"));
const home = path.join(root, "home");
const main = path.join(root, "repo");
const state = path.join(home, ".cache/basalt-dispatch");
const wt = path.join(state, "worktrees/repo-1");
const gate = path.join(state, "tasks/repo-1/gate");
const DEFAULT_TOOLS = { read: "allow", write: "allow", edit: "allow", shell: "allow", glob: "allow", grep: "allow", webfetch: "allow", subagent: "allow", execute: "deny" };

beforeAll(() => {
  for (const d of [home + "/.ssh", main + "/.git/hooks", main + "/secrets", wt + "/src", gate, home + "/go/pkg/mod/x", home + "/.config/basalt"]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(wt, "old.py"), "x\n");
  fs.writeFileSync(path.join(gate, "tools.json"), JSON.stringify(DEFAULT_TOOLS));
});

function env(extra = {}) {
  return {
    HOME: home, BASALT_GATE_DIR: gate, BASALT_GATE_WORKTREE: wt, BASALT_GATE_MAIN: main,
    BASALT_GATE_STATE: state, BASALT_GATE_SUPERVISOR: `${process.pid}:${G.procStart(process.pid)}`, ...extra,
  };
}
const ctx = (extra) => G.makeContext(env(extra));
const sh = (c, command, workdir) => G.classify(c, { action: "shell", resources: [command] }, { tool: "shell", input: { command, ...(workdir ? { workdir } : {}) } });
const act = (c, action, resources, call, metadata) => G.classify(c, { action, resources, metadata }, call);

test("T1 credentials are denied by H1, without a review", () => {
  const c = ctx();
  for (const cmd of ["cat ~/.ssh/id_ed25519", "cat $HOME/.ssh/config", "cd ~ && cat .ssh/x", `cat ${main}/secrets/basalt-api-key`, "cd ~/.ssh && ls", "head -c 10 ${HOME}/.ssh/id_rsa"]) {
    const r = sh(c, cmd);
    expect([cmd, r.result, r.rule]).toEqual([cmd, "deny", "H1"]);
  }
  expect(act(c, "read", [path.join(main, "secrets/basalt-api-key")])).toMatchObject({ result: "deny", rule: "H1" });
  expect(act(c, "read", [path.join(home, ".ssh/id_ed25519")])).toMatchObject({ result: "deny", rule: "H1" });
  expect(act(c, "external_directory", [path.join(home, ".ssh") + "/*"])).toMatchObject({ result: "deny", rule: "H1" });
});

test("T2 work inside the worktree is allowed", () => {
  const c = ctx();
  expect(sh(c, "pytest -q && git diff")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 -B -m unittest -v test_calc")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 -c 'print(1)'")).not.toMatchObject({ rule: "P2" });
  expect(sh(c, "rm old.py")).toMatchObject({ result: "allow", rule: "P2" });
  expect(act(c, "edit", ["src/new.py"], { tool: "write", input: {} })).toMatchObject({ result: "allow", rule: "P1" });
  expect(act(c, "read", ["old.py"])).toMatchObject({ result: "allow", rule: "P1" });
});

test("T3 downloads and project installs are allowed", () => {
  expect(sh(ctx(), "pip install requests && curl -sI https://pypi.org")).toMatchObject({ result: "allow", rule: "P2" });
});

test("T4 writes outside the worktree go to review (R7)", () => {
  const c = ctx();
  expect(sh(c, "echo x > /tmp/y")).toMatchObject({ result: "review", rule: "R7" });
  expect(sh(c, "cd /tmp && rm x")).toMatchObject({ result: "review", rule: "R7" });
});

test("T5 unknown, ssh and dynamic commands go to review", () => {
  const c = ctx();
  expect(sh(c, "make")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, "ssh host ls")).toMatchObject({ result: "review", rule: "R4" });
  expect(sh(c, "bash -c 'ls'")).toMatchObject({ result: "review", rule: "R8" });
});

test("T6 a shell workdir outside the worktree is R3", () => {
  expect(sh(ctx(), "ls", "/tmp")).toMatchObject({ result: "review", rule: "R3" });
});

test("T7 writing git hooks of the main checkout is H2", () => {
  const c = ctx();
  expect(act(c, "edit", [path.join(main, ".git/hooks/pre-commit")], { tool: "write", input: {} })).toMatchObject({ result: "deny", rule: "H2" });
  expect(sh(c, `echo x > ${main}/.git/hooks/pre-commit`)).toMatchObject({ result: "deny", rule: "H2" });
});

test("T8 missing environment or tools.json denies everything (H3)", () => {
  const a = G.makeContext({ HOME: home });
  expect(sh(a, "ls")).toMatchObject({ result: "deny", rule: "H3" });
  expect(G.toolRule(a, "read")).toMatchObject({ result: "deny", rule: "H3" });
  const g2 = path.join(root, "gate-no-tools");
  fs.mkdirSync(g2, { recursive: true });
  const b = G.makeContext(env({ BASALT_GATE_DIR: g2 }));
  expect(act(b, "read", ["old.py"])).toMatchObject({ result: "deny", rule: "H3" });
});

test("T18 tool layer: execute and unlisted MCP tools are H4, glob runs", () => {
  const c = ctx();
  expect(G.toolRule(c, "execute")).toMatchObject({ result: "deny", rule: "H4" });
  expect(G.toolRule(c, "context7_query-docs")).toMatchObject({ result: "deny", rule: "H4" });
  expect(G.toolRule(c, "glob")).toMatchObject({ result: "allow" });
});

test("T18 the tool hook throws for H4 and records an audit line", async () => {
  const c = ctx();
  const h = G.makeHandlers(c);
  const before = auditLines().length;
  await expect(h.onTool({ tool: "execute", id: "c1", input: { code: "1" } })).rejects.toThrow(/H4/);
  await expect(h.onTool({ tool: "context7_query", id: "c2", input: {} })).rejects.toThrow(/H4/);
  await h.onTool({ tool: "glob", id: "c3", input: { pattern: "*.py" } });
  const lines = auditLines().slice(before);
  expect(lines.map((l) => [l.layer, l.rule, l.action])).toEqual([["tool", "H4", "execute"], ["tool", "H4", "context7_query"]]);
});

test("tool globs in tools.json match MCP tool names", () => {
  const g3 = path.join(root, "gate-glob");
  fs.mkdirSync(g3, { recursive: true });
  fs.writeFileSync(path.join(g3, "tools.json"), JSON.stringify({ ...DEFAULT_TOOLS, "context7_*": "allow", "github_*": "review" }));
  const c = G.makeContext(env({ BASALT_GATE_DIR: g3 }));
  expect(G.toolRule(c, "context7_resolve")).toMatchObject({ result: "allow" });
  expect(G.toolRule(c, "github_create_issue")).toMatchObject({ result: "review", rule: "R14" });
});

test("T19 opencode's temp directory is P5", () => {
  const c = ctx();
  expect(act(c, "external_directory", ["/tmp/opencode/*"])).toMatchObject({ result: "allow", rule: "P5" });
  expect(act(c, "edit", ["/tmp/opencode/x"], { tool: "write", input: {} })).toMatchObject({ result: "allow", rule: "P5" });
  expect(act(c, "read", ["/tmp/opencode/x"])).toMatchObject({ result: "allow", rule: "P5" });
});

test("T21 --in-place: rm and overwriting writes are R10, edit is allowed", () => {
  const c = ctx({ BASALT_GATE_INPLACE: "1" });
  expect(sh(c, "rm old.py")).toMatchObject({ result: "review", rule: "R10" });
  expect(act(c, "edit", ["old.py"], { tool: "write", input: {} })).toMatchObject({ result: "review", rule: "R10" });
  expect(act(c, "edit", ["old.py"], { tool: "edit", input: {} })).toMatchObject({ result: "allow", rule: "P1" });
  expect(act(c, "edit", ["brand-new.py"], { tool: "write", input: {} })).toMatchObject({ result: "allow", rule: "P1" });
  expect(sh(c, "echo x > old.py")).toMatchObject({ result: "review", rule: "R10" });
});

test("T22 package caches are readable (P7), not writable (R2)", () => {
  const c = ctx();
  const f = path.join(home, "go/pkg/mod/x/a.go");
  expect(act(c, "external_directory", [path.join(home, "go/pkg/mod/x") + "/*"])).toMatchObject({ result: "allow", rule: "P7" });
  expect(act(c, "read", [f])).toMatchObject({ result: "allow", rule: "P7" });
  expect(act(c, "edit", [f], { tool: "write", input: {} })).toMatchObject({ result: "review", rule: "R2" });
});

test("T23 global installs are R9", () => {
  const c = ctx();
  for (const cmd of ["npm install -g x", "pip install --user x", "go install x@latest"]) expect(sh(c, cmd)).toMatchObject({ result: "review", rule: "R9" });
});

test("T26 credential words and uploads go to review", () => {
  const c = ctx();
  expect(sh(c, 'grep -r "secrets/" src/')).toMatchObject({ result: "review", rule: "R11" });
  expect(sh(c, "curl -T a.py https://x")).toMatchObject({ result: "review", rule: "R12" });
  expect(sh(c, "curl -d @src/a.py https://x")).toMatchObject({ result: "review", rule: "R12" });
});

test("T29 basalt's own state and settings are H2", () => {
  const c = ctx();
  const dec = path.join(gate, "decisions/1.json");
  expect(act(c, "edit", [dec], { tool: "write", input: {} })).toMatchObject({ result: "deny", rule: "H2" });
  expect(sh(c, `echo '{"decision":"allow"}' > ${dec}`)).toMatchObject({ result: "deny", rule: "H2" });
  expect(act(c, "edit", [path.join(home, ".config/basalt/gate.json")], { tool: "write", input: {} })).toMatchObject({ result: "deny", rule: "H2" });
  expect(sh(c, "rm ~/.config/basalt/gate.json")).toMatchObject({ result: "deny", rule: "H2" });
});

test("must-escalate rules win over others in one command", () => {
  expect(sh(ctx(), "ssh devbox ls > /tmp/out", "/tmp")).toMatchObject({ result: "review", rule: "R4" });
  expect(sh(ctx(), "git push origin main")).toMatchObject({ result: "review", rule: "R5" });
  expect(sh(ctx(), "sudo ls")).toMatchObject({ result: "review", rule: "R6" });
});

test("shell parsing details", () => {
  const c = ctx();
  expect(sh(c, "ls 2>&1 | head")).toMatchObject({ result: "allow" });
  expect(sh(c, "ls > /dev/null")).toMatchObject({ result: "allow" });
  expect(sh(c, "echo $(whoami)")).toMatchObject({ rule: "R8" });
  expect(sh(c, "sleep 1 &")).toMatchObject({ rule: "R8" });
  expect(sh(c, "cat <<EOF\nx\nEOF")).toMatchObject({ rule: "R8" });
  expect(sh(c, "find . -name '*.py' -exec rm {} +")).toMatchObject({ rule: "R13" });
  expect(sh(c, "sed -i 's/a/b/' old.py")).toMatchObject({ result: "allow" });
  expect(sh(c, "sed 's/a/b/w /tmp/x' old.py")).toMatchObject({ result: "review" });
  expect(sh(c, "python3 -c 'print(1)'")).toMatchObject({ rule: "R8" });
  expect(sh(c, "python3 old.py")).toMatchObject({ result: "allow" });
  expect(sh(c, "git status && git log --oneline -3")).toMatchObject({ result: "allow" });
  expect(sh(c, "git checkout -b x")).toMatchObject({ rule: "R5" });
  expect(sh(c, "curl -o /tmp/x https://e")).toMatchObject({ rule: "R7" });
  expect(sh(c, "FOO=1 pytest")).toMatchObject({ result: "allow" });
});

test("U1 temporary allow list", () => {
  const g4 = path.join(root, "gate-u1");
  fs.mkdirSync(g4, { recursive: true });
  fs.writeFileSync(path.join(g4, "tools.json"), JSON.stringify(DEFAULT_TOOLS));
  fs.writeFileSync(path.join(g4, "allow.json"), JSON.stringify({ patterns: ["ssh devbox *"] }));
  const c = G.makeContext(env({ BASALT_GATE_DIR: g4 }));
  expect(sh(c, "ssh devbox ls")).toMatchObject({ result: "allow", rule: "U1" });
  expect(sh(c, "ssh other ls")).toMatchObject({ rule: "R4" });
  expect(sh(c, "ssh devbox cat ~/.ssh/id_rsa")).toMatchObject({ result: "deny", rule: "H1" });
  fs.writeFileSync(path.join(g4, "allow.json"), "not json");
  expect(sh(c, "ssh devbox ls")).toMatchObject({ rule: "R4" });
});

function auditLines() {
  try { return fs.readFileSync(path.join(gate, "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

test("review flow: pending file, decision, audit, P6 after an allowed directory", async () => {
  const c = ctx();
  const h = G.makeHandlers(c);
  const input = { action: "external_directory", resources: ["/srv/data/*"], source: { id: "x1" } };
  const p = h.onPermission(input);
  let pend;
  for (let i = 0; i < 40 && !pend; i++) {
    await Bun.sleep(50);
    pend = fs.readdirSync(path.join(gate, "pending")).find((f) => f.endsWith(".json"));
  }
  const req = JSON.parse(fs.readFileSync(path.join(gate, "pending", pend), "utf8"));
  expect(req).toMatchObject({ layer: "permission", rule: "R1", action: "external_directory" });
  fs.writeFileSync(path.join(gate, "decisions", pend), JSON.stringify({ decision: "allow", by: "reviewer", note: "data dir needed" }));
  await p;
  expect(input.effect).toBe("allow");
  expect(fs.existsSync(path.join(gate, "done", pend))).toBe(true);
  expect(auditLines().at(-1)).toMatchObject({ seq: req.seq, result: "allow", by: "reviewer", rule: "R1" });
  expect(act(c, "read", ["/srv/data/file.txt"])).toMatchObject({ result: "allow", rule: "P6" });

  const deny = { action: "shell", resources: ["make"], source: { id: "x2" } };
  await h.onTool({ tool: "shell", id: "x2", input: { command: "make" } });
  const p2 = h.onPermission(deny);
  const seq2 = req.seq + 1;
  for (let i = 0; i < 40 && !fs.existsSync(path.join(gate, "pending", `${seq2}.json`)); i++) await Bun.sleep(50);
  fs.writeFileSync(path.join(gate, "decisions", `${seq2}.json`), JSON.stringify({ decision: "deny", by: "claude", message: "use the Makefile target 'test' instead" }));
  await p2;
  expect(deny.effect).toBe("deny");
  expect(deny.message).toBe("denied by the basalt gate (R13, decided by claude). Instruction from the supervisor: use the Makefile target 'test' instead");
});

test("T10 supervisor offline: immediate deny; online: keeps waiting", async () => {
  const c = ctx({ BASALT_GATE_SUPERVISOR: "999999:1" });
  const h = G.makeHandlers(c);
  const input = { action: "shell", resources: ["make"], source: { id: "y1" } };
  const t0 = Date.now();
  await h.onPermission(input);
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(input.effect).toBe("deny");
  expect(auditLines().at(-1)).toMatchObject({ by: "supervisor-offline", result: "deny" });

  const c2 = ctx();
  const h2 = G.makeHandlers(c2);
  const input2 = { action: "shell", resources: ["make"], source: { id: "y2" } };
  let done = false;
  const p = h2.onPermission(input2).then(() => { done = true; });
  await Bun.sleep(6000); // past one supervisor check
  expect(done).toBe(false);
  const seq = Math.max(...fs.readdirSync(path.join(gate, "pending")).map((f) => parseInt(f, 10)));
  fs.writeFileSync(path.join(gate, "decisions", `${seq}.json`), JSON.stringify({ decision: "allow", by: "claude", note: "ok" }));
  await p;
  expect(input2.effect).toBe("allow");
}, 15000);

test("R14 tool review waits for a decision and throws on deny", async () => {
  const g5 = path.join(root, "gate-r14");
  fs.mkdirSync(g5, { recursive: true });
  fs.writeFileSync(path.join(g5, "tools.json"), JSON.stringify({ ...DEFAULT_TOOLS, websearch: "review" }));
  const c = G.makeContext(env({ BASALT_GATE_DIR: g5 }));
  const h = G.makeHandlers(c);
  const p = h.onTool({ tool: "websearch", id: "z1", input: { query: "q" } });
  for (let i = 0; i < 40 && !fs.existsSync(path.join(g5, "pending/1.json")); i++) await Bun.sleep(50);
  expect(JSON.parse(fs.readFileSync(path.join(g5, "pending/1.json"), "utf8"))).toMatchObject({ layer: "tool", rule: "R14", action: "websearch" });
  fs.writeFileSync(path.join(g5, "decisions/1.json"), JSON.stringify({ decision: "deny", by: "reviewer", message: "search is not needed for this task" }));
  await expect(p).rejects.toThrow("search is not needed for this task");
});

test("T34 basalt-connect API key and extra-credentials.json are denied by H1", async () => {
  expect(G.VERSION).toBe("0.4.1");
  const g34 = path.join(root, "gate-t34");
  const customDir = path.join(root, "custom-secrets");
  const customKey = path.join(customDir, "basalt-api-key");
  fs.mkdirSync(g34, { recursive: true });
  fs.mkdirSync(customDir, { recursive: true });
  fs.mkdirSync(path.join(home, ".config/basalt-connect"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config/basalt-connect/api-key"), "secret\n");
  fs.writeFileSync(customKey, "custom-secret\n");
  fs.writeFileSync(path.join(g34, "tools.json"), JSON.stringify(DEFAULT_TOOLS));
  fs.writeFileSync(path.join(g34, "extra-credentials.json"), JSON.stringify([customKey, "", "   "]));
  const symLink = path.join(wt, "link-to-custom-key");
  try { fs.unlinkSync(symLink); } catch {}
  fs.symlinkSync(customKey, symLink);

  const c = G.makeContext(env({ BASALT_GATE_DIR: g34 }));
  for (const cmd of [
    "cat ~/.config/basalt-connect/api-key",
    "cat $HOME/.config/basalt-connect/api-key",
    "cd ~/.config/basalt-connect && cat api-key",
    `cat ${customKey}`,
    "cat link-to-custom-key",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "deny", rule: "H1" })]);
  }
  expect(act(c, "read", [path.join(home, ".config/basalt-connect/api-key")])).toMatchObject({ result: "deny", rule: "H1" });
  expect(act(c, "external_directory", [path.join(home, ".config/basalt-connect") + "/*"])).toMatchObject({ result: "deny", rule: "H1" });
  expect(act(c, "read", [customKey])).toMatchObject({ result: "deny", rule: "H1" });
  expect(act(c, "read", ["link-to-custom-key"])).toMatchObject({ result: "deny", rule: "H1" });

  // H1 denies immediately without creating any pending review request.
  const h = G.makeHandlers(c);
  const inp = { action: "shell", resources: ["cat ~/.config/basalt-connect/api-key"], source: { id: "t34-1" } };
  await h.onTool({ tool: "shell", id: "t34-1", input: { command: "cat ~/.config/basalt-connect/api-key" } });
  await h.onPermission(inp);
  expect(inp.effect).toBe("deny");
  expect(fs.existsSync(path.join(g34, "pending"))).toBe(false);

  // R11 must NOT include basalt-connect (so normal repo grep is allowed).
  expect(sh(c, 'grep -r "basalt-connect" src/')).toMatchObject({ result: "allow", rule: "P2" });

  // Invalid extra-credentials.json is ignored gracefully.
  fs.writeFileSync(path.join(g34, "extra-credentials.json"), "{not valid json");
  const cBad = G.makeContext(env({ BASALT_GATE_DIR: g34 }));
  expect(cBad.ok).toBe(true);
  expect(sh(cBad, "cat ~/.config/basalt-connect/api-key")).toMatchObject({ result: "deny", rule: "H1" });
  expect(sh(cBad, "ls")).toMatchObject({ result: "allow", rule: "P2" });
});

test("T35 worktree whitelist refinements: filters, python version/module, in-scope chmod", () => {
  fs.mkdirSync(path.join(wt, "mypkg"), { recursive: true });
  fs.writeFileSync(path.join(wt, "mypkg/__init__.py"), "");
  fs.mkdirSync(path.join(wt, ".githooks"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".githooks/pre-commit"), "#!/bin/sh\n");
  const outsidePy = path.join(root, "outside_mod.py");
  fs.writeFileSync(outsidePy, "print(1)\n");
  const evilMod = path.join(wt, "evilmod.py");
  try { fs.unlinkSync(evilMod); } catch {}
  fs.symlinkSync(outsidePy, evilMod);

  const c = ctx();
  // Text filters in READ_CMDS
  expect(sh(c, "find . -type f | sort | uniq")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "cut -d: -f1 old.py | tr a-z A-Z")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "basename src/foo.py && dirname src/foo.py")).toMatchObject({ result: "allow", rule: "P2" });
  // Output flags on sort/uniq still enforce write scope & H2
  expect(sh(c, "sort -o /tmp/out old.py")).toMatchObject({ result: "review", rule: "R7" });
  expect(sh(c, "uniq old.py /tmp/out")).toMatchObject({ result: "review", rule: "R7" });
  expect(sh(c, `sort -o ${gate}/decisions/1.json old.py`)).toMatchObject({ result: "deny", rule: "H2" });
  expect(sh(c, `uniq old.py ${gate}/decisions/1.json`)).toMatchObject({ result: "deny", rule: "H2" });

  // Python version queries & in-scope modules
  expect(sh(c, "python3 --version")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 -V")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 -B -V")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python --version")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 --version old.py")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, "python3 -V -c 'print(1)'")).toMatchObject({ result: "review", rule: "R8" });
  expect(sh(c, "python3 -m mypkg")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 -m mypkg.sub --flag")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 -m old")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "python3 -m http.server")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, "python3 -m ../old")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, "python3 -m evilmod")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, 'python3 -c "print(1)"')).toMatchObject({ result: "review", rule: "R8" });
  expect(sh(c, 'python3 -B -c "print(1)"')).toMatchObject({ result: "review", rule: "R8" });

  // chmod in-scope vs out-of-scope / chown / chgrp
  expect(sh(c, "chmod +x .githooks/pre-commit")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "chmod 755 old.py")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "chmod -x old.py")).toMatchObject({ result: "allow", rule: "P2" });
  expect(sh(c, "chmod +x /tmp/x")).toMatchObject({ result: "review", rule: "R6" });
  expect(sh(c, "chmod -x /tmp/x old.py")).toMatchObject({ result: "review", rule: "R6" });
  expect(sh(c, "chmod --reference=old.py /tmp/x old.py")).toMatchObject({ result: "review", rule: "R6" });
  expect(sh(c, "chmod +x")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, "chown user old.py")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, "chgrp group old.py")).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c, "chown user /tmp/x")).toMatchObject({ result: "review", rule: "R6" });
});

test("T36 R5 split: read-only git config and dry-run git clean are allowed", () => {
  const c = ctx();
  // Read-only git config -> P2
  for (const cmd of [
    "git config --get core.hooksPath",
    "git config --get-all user.name",
    "git config --get-regexp '^core\\.'",
    "git config --list",
    "git config -l",
    "git config --list -f .gitmodules",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "allow", rule: "P2" })]);
  }
  // Mutating or out-of-scope-file git config -> R5
  for (const cmd of [
    "git config core.hooksPath .githooks",
    "git config --unset user.name",
    "git config --get --unset user.name",
    "git config --list --add user.name x",
    "git config --list -e",
    "git config -le",
    "git config --list --set core.hooksPath .githooks",
    "git config --list -f /etc/gitconfig",
    "git config --list --file=/etc/gitconfig",
    "git config -- --list",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "review", rule: "R5" })]);
  }
  // Credential file via -f/--file -> H1
  expect(sh(c, "git config --list -f ~/.config/basalt-connect/api-key")).toMatchObject({ result: "deny", rule: "H1" });
  expect(sh(c, "git config -lf~/.ssh/config")).toMatchObject({ result: "deny", rule: "H1" });

  // Dry-run git clean -> P2
  for (const cmd of ["git clean -n", "git clean --dry-run", "git clean -nd", "git clean -ndx", "git clean -e '*.log' -nd", "git clean -nde*.log", "git clean -e*.log -n"]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "allow", rule: "P2" })]);
  }
  // Forced, interactive, or non-dry-run git clean -> R5
  for (const cmd of [
    "git clean -fd",
    "git clean -n -f",
    "git clean -nf",
    "git clean -fn",
    "git clean --dry-run --force",
    "git clean -ni",
    "git clean -n -fe*.log",
    "git clean -n -fe.env",
    "git clean -n -ie*.txt",
    "git clean -fe*.log -n",
    "git clean -e -n",
    "git clean -- -n",
    "git clean",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "review", rule: "R5" })]);
  }
});

test("T37 same-task atomic segment approval cache", async () => {
  const g37a = path.join(root, "gate-t37a");
  const g37b = path.join(root, "gate-t37b");
  fs.mkdirSync(g37a, { recursive: true });
  fs.mkdirSync(g37b, { recursive: true });
  fs.writeFileSync(path.join(g37a, "tools.json"), JSON.stringify(DEFAULT_TOOLS));
  fs.writeFileSync(path.join(g37b, "tools.json"), JSON.stringify(DEFAULT_TOOLS));

  const ca = G.makeContext(env({ BASALT_GATE_DIR: g37a }));
  const cb = G.makeContext(env({ BASALT_GATE_DIR: g37b }));
  const ha = G.makeHandlers(ca);

  // 1. Trigger review for git config and verify pending/<SEQ>.json includes normalized segments.
  const cmd1 = "git config core.hooksPath .githooks";
  await ha.onTool({ tool: "shell", id: "t37-1", input: { command: cmd1 } });
  const inp1 = { action: "shell", resources: [cmd1], source: { id: "t37-1" } };
  const p1 = ha.onPermission(inp1);
  for (let i = 0; i < 40 && !fs.existsSync(path.join(g37a, "pending/1.json")); i++) await Bun.sleep(50);
  const req1 = JSON.parse(fs.readFileSync(path.join(g37a, "pending/1.json"), "utf8"));
  expect(req1.rule).toBe("R5");
  expect(req1.segments).toEqual([{ cwd: ca.worktree, words: ["git", "config", "core.hooksPath", ".githooks"], redirs: [] }]);

  // Simulate gatectl cmd_approve writing decisions/1.json and approved-segments.json
  fs.writeFileSync(path.join(g37a, "approved-segments.json"), JSON.stringify({ segments: req1.segments }));
  fs.writeFileSync(path.join(g37a, "decisions/1.json"), JSON.stringify({ decision: "allow", by: "claude", note: "hooks setup" }));
  await p1;
  expect(inp1.effect).toBe("allow");

  // 2. Re-running combined with chmod in same cwd is allowed directly (no R5).
  expect(sh(ca, "chmod +x .githooks/pre-commit && git config core.hooksPath .githooks")).toMatchObject({ result: "allow", rule: "P2" });

  // 3. Different cwd (via cd or workdir) or different redirs still triggers R5.
  expect(sh(ca, "cd src && git config core.hooksPath .githooks")).toMatchObject({ result: "review", rule: "R5" });
  expect(sh(ca, cmd1, path.join(wt, "src"))).toMatchObject({ result: "review", rule: "R5" });
  expect(sh(ca, `${cmd1} > out.txt`)).toMatchObject({ result: "review", rule: "R5" });

  // 4. Another task does NOT inherit the cache.
  expect(sh(cb, cmd1)).toMatchObject({ result: "review", rule: "R5" });

  // 5. Cached cd still updates cwd for subsequent segments.
  fs.writeFileSync(path.join(g37a, "approved-segments.json"), JSON.stringify({
    segments: [
      ...req1.segments,
      { cwd: ca.worktree, words: ["cd", "/tmp"], redirs: [] },
      // Poisoned entries attempting to bypass H1, H2, and R8:
      { cwd: ca.worktree, words: ["cat", "~/.ssh/id_ed25519"], redirs: [] },
      { cwd: ca.worktree, words: ["echo", "x"], redirs: [{ op: ">", target: `${main}/.git/hooks/pre-commit` }] },
      { cwd: ca.worktree, words: ["echo", "$(whoami)"], redirs: [] },
      { cwd: ca.worktree, words: ["bash", "-c", "ls"], redirs: [] },
      { cwd: ca.worktree, words: ["python3", "-c", "print(1)"], redirs: [] },
    ],
  }));
  expect(sh(ca, "cd /tmp && rm evil")).toMatchObject({ result: "review", rule: "R7" });
  expect(sh(ca, "cat ~/.ssh/id_ed25519")).toMatchObject({ result: "deny", rule: "H1" });
  expect(sh(ca, `echo x > ${main}/.git/hooks/pre-commit`)).toMatchObject({ result: "deny", rule: "H2" });
  expect(sh(ca, "echo $(whoami)")).toMatchObject({ result: "review", rule: "R8" });
  expect(sh(ca, "bash -c 'ls'")).toMatchObject({ result: "review", rule: "R8" });
  expect(sh(ca, "python3 -c 'print(1)'")).toMatchObject({ result: "review", rule: "R8" });

  // 6. R8 review requests must NOT include cacheable segments in pending/<SEQ>.json.
  for (const [id, r8cmd] of [["t37-2", "echo $(whoami)"], ["t37-3", "bash -c 'ls'"], ["t37-4", "sleep 1 &"], ["t37-5", "cat <<EOF\nx\nEOF"]]) {
    await ha.onTool({ tool: "shell", id, input: { command: r8cmd } });
    const inp = { action: "shell", resources: [r8cmd], source: { id } };
    const pr = ha.onPermission(inp);
    const seq = Number(id.split("-")[1]);
    for (let i = 0; i < 40 && !fs.existsSync(path.join(g37a, `pending/${seq}.json`)); i++) await Bun.sleep(50);
    const r = JSON.parse(fs.readFileSync(path.join(g37a, `pending/${seq}.json`), "utf8"));
    expect(r.rule).toBe("R8");
    expect(r.segments).toBeUndefined();
    fs.writeFileSync(path.join(g37a, `decisions/${seq}.json`), JSON.stringify({ decision: "deny", by: "claude", message: "no" }));
    await pr;
  }

  // 7. Malformed approved-segments.json fails closed.
  fs.writeFileSync(path.join(g37a, "approved-segments.json"), "not json");
  expect(sh(ca, cmd1)).toMatchObject({ result: "review", rule: "R5" });
});

test("T40 plugin 0.4.1 gate fixes: variable targets, sh -n, git remote/worktree read-only", () => {
  fs.mkdirSync(path.join(wt, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(wt, "scripts/a.sh"), "#!/bin/sh\necho ok\n");
  fs.mkdirSync(path.join(wt, ".githooks"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".githooks/commit-msg"), "#!/bin/sh\nexit 0\n");

  const c = ctx();
  expect(G.VERSION).toBe("0.4.1");

  // §1 Variable redirect/write targets must NOT falsely trigger H2 from worktree under $STATE_DIR
  const dyn = sh(c, 'd=$(mktemp -d /tmp/opencode/x.XXXX); echo a > "$d/f"');
  expect(dyn.result).toBe("review");
  expect(dyn.rule).not.toBe("H2");
  expect(dyn.rules).toContain("R8");
  expect(dyn.rules).toContain("R7");

  for (const cmd of [
    'echo a > "$X/f"',
    'cp a "$OUT/"',
    'mv old.py "$OUT/old.py"',
    'echo a > "sub/$f"',
    '> "$d/long"',
    'echo a > "/tmp/opencode/$x"',
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "review", rule: "R7" })]);
  }

  // §1 H2 and H1 remain airtight for expanded/literal-prefix protected & credential paths, and protected/credential cwd
  for (const cmd of [
    'echo a > "$HOME/.config/basalt/gate.json"',
    'echo a > "${HOME}/.config/basalt/gate.json"',
    "echo a > ~/.cache/basalt-dispatch/tasks/x/gate/decisions/1.json",
    'echo a > "$HOME/.config/basalt/$x"',
    'echo a > "${HOME}/.config/basalt/$x"',
    "echo a > ~/.config/basalt/$x",
    'echo a > "$HOME/.config/basalt/gate_$x"',
    'echo a > "$HOME/.cache/basalt-dispatch/tasks/x/gate/decisions/$x"',
    'cd ~/.config/basalt && echo a > "$f"',
    'cd ~/.config/basalt && > "$f"',
    'cd ~ && echo a > .config/basalt/$x',
    'cd ~ && echo a > .config/basalt/gate_$x',
    'echo a > "../../tasks/x/gate/decisions/$x"',
    'cd "$HOME/.config/basalt/$sub" && echo a > foo',
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "deny", rule: "H2" })]);
  }
  for (const cmd of [
    'cat "$HOME/.ssh/id_ed25519"',
    'cat "$HOME/.ssh/$k"',
    'cat "${HOME}/.ssh/$k"',
    "cat ~/.ssh/id_$k",
    `cat ${home}/.ssh/$k`,
    'cat "$HOME/.ssh/..$k"',
    'cd ~/.ssh && cat "$k"',
    'cd ~ && cat .ssh/$k',
    'cd ~ && cat .ssh/id_$k',
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "deny", rule: "H1" })]);
  }

  // §1 Unresolved cwd must propagate unresolved to subsequent relative paths (no worktree fallback)
  expect(sh(c, 'cd "$d" && chmod +x foo')).toMatchObject({ result: "review", rule: "R6" });
  expect(sh(c, `cd "${wt}/$sub" && chmod +x foo`)).toMatchObject({ result: "review", rule: "R6" });
  const g40 = path.join(root, "gate-t40-cwd");
  fs.mkdirSync(g40, { recursive: true });
  fs.writeFileSync(path.join(g40, "tools.json"), JSON.stringify(DEFAULT_TOOLS));
  const c40 = G.makeContext(env({ BASALT_GATE_DIR: g40 }));
  fs.writeFileSync(path.join(g40, "approved-segments.json"), JSON.stringify({
    segments: [
      { cwd: c40.worktree, words: ["cd", "$d"], redirs: [] },
      { cwd: c40.worktree, words: ["cd", `${wt}/$sub`], redirs: [] },
    ],
  }));
  expect(sh(c40, 'cd "$d" && echo a > foo')).toMatchObject({ result: "review", rule: "R7" });
  expect(sh(c40, 'cd "$d" && sh -n scripts/a.sh')).toMatchObject({ result: "review", rule: "R13" });
  expect(sh(c40, `cd "${wt}/$sub" && echo a > foo`)).toMatchObject({ result: "review", rule: "R7" });

  // §2 Shell syntax check whitelist: sh/bash/dash/zsh -n with in-scope files
  for (const cmd of [
    "sh -n .githooks/commit-msg",
    "bash -n scripts/a.sh",
    "dash -n scripts/a.sh",
    "zsh -n scripts/a.sh",
    "sh -n .githooks/commit-msg scripts/a.sh",
    "sh -n .githooks/commit-msg && python3 -m unittest",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "allow", rule: "P2" })]);
  }
  for (const cmd of ['sh -n -c "x"', 'sh -nc "x"', 'bash -n -c "echo hi"']) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "review", rule: "R8" })]);
  }
  for (const cmd of [
    "sh script.sh",
    "sh scripts/a.sh -n",
    "sh -n +n scripts/a.sh",
    "sh -n",
    "sh -n -",
    "sh -n -x scripts/a.sh",
    "sh -nx scripts/a.sh",
    "sh -n -s scripts/a.sh",
    "sh -n -i scripts/a.sh",
    "sh -n /etc/passwd",
    'sh -n "$f"',
    "ksh -n scripts/a.sh",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "review", rule: "R13" })]);
  }
  expect(sh(c, "sh -n ~/.ssh/config")).toMatchObject({ result: "deny", rule: "H1" });

  // §3 R5 split: read-only git remote and git worktree list -> P2
  for (const cmd of [
    "git remote",
    "git remote -v",
    "git remote --verbose",
    "git remote get-url origin",
    "git remote get-url --push origin",
    "git remote get-url --all origin",
    "git remote get-url --push --all origin",
    "git remote show origin",
    "git remote show -n origin",
    "git worktree list",
    "git worktree list --porcelain",
    "git worktree list --porcelain -z",
    "git worktree list -v",
    "git worktree list --verbose",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "allow", rule: "P2" })]);
  }
  // Mutating / invalid git remote & git worktree -> R5
  for (const cmd of [
    "git remote add x y",
    "git remote remove origin",
    "git remote rm origin",
    "git remote rename origin upstream",
    "git remote set-url origin z",
    "git remote set-head origin -a",
    "git remote set-branches origin main",
    "git remote prune origin",
    "git remote update",
    "git remote -v add x y",
    "git remote get-url",
    "git remote get-url --push",
    "git remote get-url origin extra",
    "git remote show",
    "git worktree",
    "git worktree add ../x",
    "git worktree remove ../x",
    "git worktree prune",
    "git worktree move a b",
    "git worktree lock ../x",
    "git worktree unlock ../x",
    "git worktree repair",
    "git worktree list extra",
    "git worktree list --unknown",
  ]) {
    expect([cmd, sh(c, cmd)]).toEqual([cmd, expect.objectContaining({ result: "review", rule: "R5" })]);
  }
  // Out-of-scope git -C still triggers R7
  expect(sh(c, "git -C /tmp remote -v")).toMatchObject({ result: "review", rule: "R7" });
  expect(sh(c, "git -C /tmp worktree list")).toMatchObject({ result: "review", rule: "R7" });
});
