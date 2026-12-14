// Replays a scenario against the gate plugin, the way opencode would call it.
// $FAKE_SCENARIO: JSON list of steps, run in order:
//   {"tool": "shell", "command": "make"}             tool hook, permission hook, then run it if allowed
//   {"tool": "write", "path": "a.txt", "content": "x"}
//   {"tool": "read", "path": "/etc/hostname"}         (external_directory first when outside)
//   {"tool": "execute", "input": {...}}               tool hook only
//   {"tool": "shell", "command": "ssh devbox ls", "norun": true}   do not actually run it
//   {"parallel": [step, step]}                        steps at the same time
//   {"sleep": 2}
//   {"exit": 3}
// Prints one line per step: "<n> <tool> <allow|deny> <message>".
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const cfg = process.env.OPENCODE_CONFIG_DIR;
const steps = JSON.parse(fs.readFileSync(process.env.FAKE_SCENARIO, "utf8"));
const hooks = {};
if (!process.env.FAKE_NO_PLUGIN) {
  const mod = await import(path.join(cfg, "plugins", "gate.js"));
  mod.default.setup({
    tool: { hook: (name, fn) => { hooks["tool." + name] = fn; } },
    permission: { hook: (name, fn) => { hooks["perm." + name] = fn; } },
  });
} else {
  await new Promise((r) => setTimeout(r, 60000));
}

let n = 0;
async function call(tool, input, perms) {
  const id = `call_${++n}`;
  try {
    await hooks["tool.execute.before"]({ tool, id, input });
  } catch (e) {
    console.log(`${n} ${tool} deny ${e.message}`);
    return false;
  }
  for (const p of perms) {
    const req = { action: p.action, resources: p.resources, metadata: p.metadata, source: { type: "tool", id }, effect: "allow" };
    await hooks["perm.evaluate"](req);
    if (req.effect !== "allow") { console.log(`${n} ${tool} deny ${req.message || ""}`); return false; }
  }
  console.log(`${n} ${tool} allow`);
  return true;
}

async function run(s) {
  if (s.parallel) { await Promise.all(s.parallel.map(run)); return; }
  if (s.sleep) { await new Promise((r) => setTimeout(r, s.sleep * 1000)); return; }
  if (s.exit !== undefined) process.exit(s.exit);
  await step(s);
}

const outside = (p) => path.isAbsolute(p) && !path.resolve(p).startsWith(process.cwd() + "/");
for (const s of steps) await run(s);
console.log("fake opencode: done");

async function step(s) {
  if (s.tool === "shell") {
    if (await call("shell", { command: s.command, ...(s.workdir ? { workdir: s.workdir } : {}) }, [{ action: "shell", resources: [s.command] }]) && !s.norun) {
      const r = spawnSync("bash", ["-c", s.command], { cwd: s.workdir || process.cwd(), encoding: "utf8" });
      if (r.stdout) process.stdout.write(r.stdout);
    }
  } else if (s.tool === "write" || s.tool === "edit") {
    const perms = [];
    if (outside(s.path)) perms.push({ action: "external_directory", resources: [path.dirname(s.path) + "/*"] });
    perms.push({ action: "edit", resources: [s.path], metadata: { files: [{ file: s.path, patch: `+++ ${s.path}\n+${s.content}\n` }] } });
    if (await call(s.tool, { path: s.path, content: s.content }, perms)) {
      fs.mkdirSync(path.dirname(path.resolve(s.path)), { recursive: true });
      fs.writeFileSync(s.path, s.content);
    }
  } else if (s.tool === "read") {
    const perms = [];
    if (outside(s.path)) perms.push({ action: "external_directory", resources: [path.dirname(s.path) + "/*"] });
    perms.push({ action: "read", resources: [s.path] });
    await call("read", { path: s.path }, perms);
  } else {
    await call(s.tool, s.input || {}, s.perms || []);
  }
}
