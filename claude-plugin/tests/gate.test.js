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
  expect(sh(c, "python3 -c 'print(1)'")).toMatchObject({ rule: "R13" });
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
