// basalt gate: an approval gate for opencode tasks started by basalt-dispatch.
//
// Loaded only into the opencode that basalt-dispatch starts (through a task
// specific OPENCODE_CONFIG_DIR). Every tool call and permission request is
// classified by fixed rules (spec/gate.md §3.1): hard deny, auto allow, or
// review. A review pauses the call: the request is written to
// <gate>/pending/<SEQ>.json and the call waits for <gate>/decisions/<SEQ>.json,
// written by the dispatch runner (reviewer model), by Claude or by the user.
//
// Plain JavaScript, no dependencies (spec/gate.md). Runs inside opencode v2 (Bun).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "0.4.1";
const POLL_MS = 500;
const SUPERVISOR_CHECK_MS = 5000;
const DIFF_MAX = 8 * 1024;
const AUDIT_RES_MAX = 500;
const MUST_ESCALATE = new Set(["R4", "R5", "R6", "R9"]);

// ---------------------------------------------------------------- context ---

function makeContext(env = process.env) {
  const need = ["BASALT_GATE_DIR", "BASALT_GATE_WORKTREE", "BASALT_GATE_MAIN", "BASALT_GATE_STATE", "BASALT_GATE_SUPERVISOR"];
  const missing = need.filter((k) => !env[k]);
  const home = env.HOME || os.homedir();
  const ctx = {
    ok: missing.length === 0,
    missing,
    home,
    gate: env.BASALT_GATE_DIR || "",
    worktree: env.BASALT_GATE_WORKTREE ? realish(env.BASALT_GATE_WORKTREE) : "",
    worktreeLex: env.BASALT_GATE_WORKTREE ? path.resolve(env.BASALT_GATE_WORKTREE) : "",
    main: env.BASALT_GATE_MAIN ? realish(env.BASALT_GATE_MAIN) : "",
    state: env.BASALT_GATE_STATE ? realish(env.BASALT_GATE_STATE) : "",
    supervisor: env.BASALT_GATE_SUPERVISOR || "",
    inplace: env.BASALT_GATE_INPLACE === "1",
    tools: null,
    allowedDirs: new Set(), // P6: external_directory dirs allowed in this task
    calls: new Map(), // tool call id -> {tool, input}
  };
  if (ctx.ok) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(ctx.gate, "tools.json"), "utf8"));
      if (t && typeof t === "object" && !Array.isArray(t)) ctx.tools = t;
    } catch {
      ctx.tools = null;
    }
    if (!ctx.tools) { ctx.ok = false; ctx.missing.push("tools.json"); }
  }
  const h = home;
  ctx.credentials = [];
  for (const p of [
    ".ssh", ".gnupg", ".cloudflared", ".config/opencode", ".config/basalt-connect", ".claude", ".netrc", ".git-credentials",
    ".config/gh", ".docker/config.json", ".aws", ".kube", ".local/share/keyrings",
  ].map((x) => path.join(h, x))) {
    ctx.credentials.push(p);
    const rp = realish(p);
    if (rp !== p) ctx.credentials.push(rp);
  }
  if (ctx.main) ctx.credentials.push(path.join(ctx.main, "secrets"));
  if (ctx.gate) {
    try {
      const extra = JSON.parse(fs.readFileSync(path.join(ctx.gate, "extra-credentials.json"), "utf8"));
      if (Array.isArray(extra)) {
        for (const item of extra) {
          if (typeof item === "string" && item.trim()) {
            const lex = path.resolve(item);
            const real = realish(lex);
            ctx.credentials.push(lex);
            if (real !== lex) ctx.credentials.push(real);
          }
        }
      }
    } catch { /* missing or invalid extra-credentials.json: ignore */ }
  }
  ctx.protected = [path.join(h, ".config/basalt")];
  const basaltReal = realish(ctx.protected[0]);
  if (basaltReal !== ctx.protected[0]) ctx.protected.push(basaltReal);
  if (ctx.state) ctx.protected.push(ctx.state);
  if (ctx.main) ctx.protected.push(path.join(ctx.main, ".git/hooks"), path.join(ctx.main, ".git/config"));
  ctx.caches = [path.join(h, "go/pkg/mod"), path.join(h, ".cache/go-build"), path.join(h, ".npm")];
  ctx.pyLib = path.join(h, ".local/lib");
  return ctx;
}

// ------------------------------------------------------------------ paths ---

function under(p, dir) {
  return !!p && !!dir && (p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/"));
}

// Resolve symlinks for the longest existing prefix of p (p absolute).
function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      const r = fs.realpathSync(cur);
      return rest.length ? path.join(r, ...rest.reverse()) : r;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

// spec/gate.md §3.1. Returns {lex, real, variable, unresolved, hasChecks, checks}:
// lexical absolute path with ~ and $HOME expanded, the same with symlinks resolved,
// whether the word used ~ or $, and whether an unresolved $ remained after expansion.
// base may be a directory string or a resolved path object (e.g. cwd).
function resolvePath(ctx, word, base) {
  let w = String(word);
  const variable = /^~|\$/.test(w);
  if (w === "~") w = ctx.home;
  else if (w.startsWith("~/")) w = ctx.home + w.slice(1);
  w = w.replace(/\$\{HOME\}|\$HOME\b/g, () => ctx.home);
  const baseObj = base && typeof base === "object" ? base : null;
  const baseUnresolved = !!baseObj?.unresolved;
  const baseDir = baseObj ? baseObj.lex : (base || ctx.worktree || "/");
  const dollar = w.indexOf("$");
  if (dollar >= 0) {
    const prefix = w.slice(0, dollar);
    if (prefix.startsWith("/")) {
      const lex = path.resolve(prefix);
      const checks = [{ lex, real: realish(lex) }];
      if (!prefix.endsWith("/")) {
        const dirPrefix = prefix.slice(0, prefix.lastIndexOf("/") + 1);
        const dlex = path.resolve(dirPrefix);
        if (dlex !== lex) checks.push({ lex: dlex, real: realish(dlex) });
      }
      return { lex, real: checks[0].real, variable: true, unresolved: true, hasChecks: true, checks };
    }
    if (prefix !== "" && !baseUnresolved) {
      const dir = baseDir || ctx.worktree || "/";
      const lex = path.resolve(dir, prefix);
      const checks = [{ lex, real: realish(lex) }];
      if (!prefix.endsWith("/")) {
        const slash = prefix.lastIndexOf("/");
        const dlex = slash >= 0 ? path.resolve(dir, prefix.slice(0, slash + 1)) : path.resolve(dir);
        if (dlex !== lex) checks.push({ lex: dlex, real: realish(dlex) });
      }
      return { lex, real: checks[0].real, variable: true, unresolved: true, hasChecks: true, checks };
    }
    return { lex: "", real: "", variable: true, unresolved: true, hasChecks: false, checks: [] };
  }
  if (!w.startsWith("/") && baseUnresolved) {
    return { lex: "", real: "", variable: true, unresolved: true, hasChecks: false, checks: [] };
  }
  const lex = path.resolve(baseDir || ctx.worktree || "/", w);
  return { lex, real: realish(lex), variable, unresolved: false, hasChecks: false, checks: [] };
}

const inWorktree = (ctx, r) => !!ctx.worktree && !!r.lex && under(r.lex, ctx.worktree) && under(r.real, ctx.worktree);
const inWorktreeForState = (ctx, pt) => !!ctx.worktree && !!pt.lex && under(pt.real, ctx.worktree) && (under(pt.lex, ctx.worktree) || under(pt.lex, ctx.worktreeLex));
function inScope(ctx, r) {
  return !r.variable && !r.unresolved && inWorktree(ctx, r);
}
const anyUnder = (r, dirs) => dirs.some((d) => under(r.lex, d) || under(r.real, d));
const pointIsCredential = (ctx, pt) => anyUnder(pt, ctx.credentials);
// The task's own worktree lives under $STATE_DIR/worktrees: it is the one
// part of $STATE_DIR the task may change.
const pointIsProtected = (ctx, pt) => ctx.protected.some((d) =>
  (under(pt.lex, d) || under(pt.real, d)) && !(d === ctx.state && inWorktreeForState(ctx, pt))
);
function isCredential(ctx, r, cwd) {
  if (r.unresolved) {
    if (r.hasChecks) return r.checks.some((pt) => pointIsCredential(ctx, pt));
    return !!cwd && isCredential(ctx, cwd);
  }
  return pointIsCredential(ctx, r);
}
function isProtected(ctx, r, cwd) {
  if (r.unresolved) {
    if (r.hasChecks) return r.checks.some((pt) => pointIsProtected(ctx, pt));
    return !!cwd && isProtected(ctx, cwd);
  }
  return pointIsProtected(ctx, r);
}
function isCache(ctx, r) {
  if (r.unresolved) return false;
  if (anyUnder(r, ctx.caches)) return true;
  for (const p of [r.lex, r.real]) {
    if (under(p, ctx.pyLib) && /^python/.test(p.slice(ctx.pyLib.length + 1))) return true;
  }
  return false;
}
const OPENCODE_TMP_REAL = realish("/tmp/opencode");
const isOpencodeTmp = (r) => !r.unresolved && (under(r.lex, "/tmp/opencode") || under(r.lex, OPENCODE_TMP_REAL)) && under(r.real, OPENCODE_TMP_REAL);
const isUsr = (r) => !r.unresolved && under(r.lex, "/usr") && under(r.real, "/usr");

// external_directory resources look like "/etc/*".
const dirOfPattern = (s) => String(s).replace(/\/\*+$/, "").replace(/\*+$/, "") || "/";

// ------------------------------------------------------------------- glob ---

function globToRegex(g) {
  let re = "^";
  for (const ch of String(g)) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(re + "$", "s");
}
const globMatch = (g, s) => globToRegex(g).test(String(s));

// --------------------------------------------------------------- shell ---

// Split a command line into segments of words and redirections. Marks
// constructs that cannot be judged statically (R8).
function parseShell(cmd) {
  const res = { segments: [], dynamic: false, background: false, heredoc: false };
  let seg = { words: [], redirs: [] };
  let word = "", inWord = false, pendingRedir = null;
  const s = String(cmd);
  const endWord = () => {
    if (!inWord) return;
    if (pendingRedir) { seg.redirs.push({ op: pendingRedir, target: word }); pendingRedir = null; }
    else seg.words.push(word);
    word = ""; inWord = false;
  };
  const endSeg = () => {
    endWord();
    if (seg.words.length || seg.redirs.length) res.segments.push(seg);
    seg = { words: [], redirs: [] };
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i], n = s[i + 1];
    if (c === "\\") { if (n === "\n") { i++; continue; } word += n ?? ""; inWord = true; i++; continue; }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      word += j < 0 ? s.slice(i + 1) : s.slice(i + 1, j); inWord = true; i = j < 0 ? s.length : j; continue;
    }
    if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === "\\" && j + 1 < s.length) { word += s[j + 1]; j++; continue; }
        if (s[j] === "`" || (s[j] === "$" && s[j + 1] === "(")) res.dynamic = true;
        word += s[j];
      }
      inWord = true; i = j; continue;
    }
    if (c === "`" || (c === "$" && n === "(")) res.dynamic = true;
    if ((c === "<" || c === ">") && n === "(") res.dynamic = true; // process substitution
    if (c === " " || c === "\t") { endWord(); continue; }
    if (c === "\n" || c === ";") { endSeg(); continue; }
    if (c === "&" && n === "&") { endSeg(); i++; continue; }
    if (c === "|" && n === "|") { endSeg(); i++; continue; }
    if (c === "|") { endSeg(); if (n === "&") i++; continue; }
    if (c === "<" && n === "<") { res.heredoc = true; endWord(); i++; if (s[i + 1] === "<") i++; pendingRedir = "<<"; continue; }
    if (c === ">" || c === "<" || (c === "&" && n === ">")) {
      // fd prefix like 2> : the digits typed so far belong to the operator
      let op = "";
      if (inWord && /^\d+$/.test(word)) { op = word; word = ""; inWord = false; } else endWord();
      if (c === "&") { op += "&>"; i++; } else op += c;
      if (s[i + 1] === ">" ) { op += ">"; i++; }
      if (s[i + 1] === "|") { i++; }
      if (s[i + 1] === "&") { // >&2, 2>&1 : fd duplication, no file
        i++;
        let j = i + 1; while (j < s.length && /[\d-]/.test(s[j])) j++;
        i = j - 1; continue;
      }
      pendingRedir = op; continue;
    }
    if (c === "&") { res.background = true; endSeg(); continue; }
    word += c; inWord = true;
  }
  endSeg();
  if (pendingRedir) res.dynamic = true;
  for (const sg of res.segments) {
    while (sg.words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(sg.words[0])) sg.words.shift();
  }
  return res;
}

const isOpt = (w) => w.startsWith("-") && w !== "-";
const nonOpts = (args) => args.filter((w) => !isOpt(w));

// Files a segment writes, deletes, moves or creates (spec/gate.md §3.1).
function writeTargets(words, redirs) {
  const [cmd, ...a] = words;
  const t = [];
  const args = nonOpts(a);
  switch (cmd) {
    case "rm": case "rmdir": case "touch": case "mkdir": case "tee": case "truncate": case "shred": case "unlink":
      t.push(...args); break;
    case "mv": t.push(...args); break; // the sources disappear, the destination changes
    case "cp": case "ln": case "install": {
      const ti = a.findIndex((w) => w === "-t" || w === "--target-directory");
      if (ti >= 0 && a[ti + 1]) t.push(a[ti + 1]);
      else if (args.length) t.push(args[args.length - 1]);
      for (const w of a) if (w.startsWith("--target-directory=")) t.push(w.split("=")[1]);
      break;
    }
    case "chmod": case "chown": case "chgrp": t.push(...chmodTargets(a, cmd === "chmod")); break;
    case "sort": {
      let endOpts = false;
      for (let i = 0; i < a.length; i++) {
        const w = a[i];
        if (!endOpts && w === "--") { endOpts = true; continue; }
        if (endOpts) break;
        if (w === "-o" || w === "--output") { t.push(a[i + 1] ?? ""); i++; }
        else if (w.startsWith("--output=")) t.push(w.slice(9));
        else if (w === "-t" || w === "-k" || w === "-S" || w === "-T") { i++; }
        else if (/^-[a-zA-Z]*o/.test(w)) {
          const oi = w.indexOf("o");
          if (!/[tkST]/.test(w.slice(1, oi))) {
            const rest = w.slice(oi + 1);
            if (rest) t.push(rest);
            else { t.push(a[i + 1] ?? ""); i++; }
          }
        }
      }
      break;
    }
    case "uniq": {
      const pos = [];
      let endOpts = false;
      for (let i = 0; i < a.length; i++) {
        const w = a[i];
        if (!endOpts && w === "--") { endOpts = true; continue; }
        if (!endOpts && (w === "-f" || w === "-s" || w === "-w" || w === "--skip-fields" || w === "--skip-chars" || w === "--check-chars")) { i++; continue; }
        if (!endOpts && isOpt(w)) continue;
        pos.push(w);
      }
      if (pos.length >= 2) t.push(pos[1]);
      break;
    }
    case "sed": if (a.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith("--in-place"))) t.push(...sedFiles(a)); break;
    case "dd": for (const w of a) if (w.startsWith("of=")) t.push(w.slice(3)); break;
    case "curl":
      for (let i = 0; i < a.length; i++) {
        if (a[i] === "-o" || a[i] === "--output") t.push(a[i + 1] ?? "");
        else if (a[i].startsWith("--output=")) t.push(a[i].slice(9));
        else if (/^-o./.test(a[i])) t.push(a[i].slice(2));
      }
      break;
    case "wget":
      for (let i = 0; i < a.length; i++) {
        if (a[i] === "-O" || a[i] === "-P" || a[i] === "--output-document" || a[i] === "--directory-prefix") t.push(a[i + 1] ?? "");
        else if (/^--(output-document|directory-prefix)=/.test(a[i])) t.push(a[i].split("=").slice(1).join("="));
        else if (/^-[OP]./.test(a[i])) t.push(a[i].slice(2));
      }
      break;
    case "git": {
      const g = gitSub(a);
      if (g.sub === "clone") { const r = nonOpts(g.rest); if (r.length >= 2) t.push(r[1]); }
      break;
    }
  }
  for (const r of redirs) if (r.op.includes(">")) t.push(r.target);
  return t.filter((x) => x !== "" && x !== "/dev/null" && x !== "-");
}

function sedFiles(a) {
  const files = [];
  let haveScript = a.some((w) => w === "-e" || w === "-f" || w.startsWith("--expression") || w.startsWith("--file"));
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === "-e" || w === "-f") { i++; continue; }
    if (isOpt(w)) continue;
    if (!haveScript) { haveScript = true; continue; }
    files.push(w);
  }
  return files;
}

function sedScripts(a) {
  const scripts = [];
  let haveScript = a.some((w) => w === "-e" || w.startsWith("--expression"));
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === "-e") { scripts.push(a[i + 1] ?? ""); i++; continue; }
    if (w.startsWith("--expression=")) { scripts.push(w.slice(13)); continue; }
    if (w === "-f") return null; // script from a file: cannot judge
    if (isOpt(w)) continue;
    if (!haveScript) { scripts.push(w); haveScript = true; }
  }
  return scripts;
}

function gitSub(a) {
  let i = 0;
  const cdirs = [];
  while (i < a.length && isOpt(a[i])) {
    if (a[i] === "-C" || a[i] === "-c" || a[i] === "--git-dir" || a[i] === "--work-tree") { if (a[i] === "-C") cdirs.push(a[i + 1]); i += 2; }
    else i++;
  }
  return { sub: a[i] || "", rest: a.slice(i + 1), cdirs };
}

// Words of a segment that may name a path, for H1: every argument, the value
// of --opt=value, and redirection targets.
function pathWords(words, redirs) {
  const out = [];
  for (const w of words.slice(1)) {
    if (w.includes("=") && w.startsWith("-")) out.push(w.slice(w.indexOf("=") + 1));
    else if (/^-[a-zA-Z]./.test(w) && /[~/]/.test(w)) out.push(w.slice(2));
    else if (!isOpt(w)) out.push(w);
    if (!isOpt(w) && /^[^=]+=/.test(w)) out.push(w.slice(w.indexOf("=") + 1)); // dd if=..., of=...
  }
  for (const r of redirs) out.push(r.target);
  return out;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const SYNTAX_CHECK_SHELLS = new Set(["sh", "bash", "dash", "zsh"]);
const GIT_WT_LIST_FLAGS = new Set(["--porcelain", "-z", "-v", "--verbose"]);
const R8_CMDS = new Set(["eval", "xargs", "exec", "source", "."]);
const R6_CMDS = new Set(["sudo", "su", "doas", "systemctl", "kill", "pkill", "killall", "crontab", "reboot", "shutdown", "service", "launchctl"]);
const READ_CMDS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "sed", "diff", "pwd", "sort", "uniq", "cut", "tr", "basename", "dirname"]);
const FILE_CMDS = new Set(["echo", "printf", "mkdir", "touch", "cp", "mv", "rm"]);
const FIND_BAD = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const NET_CMDS = new Set(["nc", "ncat", "netcat", "socat"]);
const PY_MOD_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const GIT_CFG_READ = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
const GIT_CFG_WRITE = new Set([
  "--unset", "--unset-all", "--add", "--replace-all",
  "--rename-section", "--remove-section", "-e", "--edit", "--set", "--set-all",
]);

const isPython = (base) => base === "python" || base === "python3" || /^python3\.\d+$/.test(base);

function isPythonInline(a) {
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === "--" || w === "-m") return false;
    if (w === "-W" || w === "-X") { i++; continue; }
    if (w === "-c" || /^-[a-zA-Z]*c/.test(w)) return true;
    if (!isOpt(w)) return false;
  }
  return false;
}

function isR8Segment(base, a) {
  if (SHELLS.has(base) && a.some((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w))) return true;
  if (R8_CMDS.has(base)) return true;
  if (isPython(base) && isPythonInline(a)) return true;
  return false;
}

function chmodTargets(a, allowDashMode) {
  const out = [];
  let haveMode = false, endOpts = false;
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (!endOpts && w === "--") { endOpts = true; continue; }
    if (!endOpts && w === "--reference") { haveMode = true; i++; continue; }
    if (!endOpts && w.startsWith("--reference=")) { haveMode = true; continue; }
    if (!endOpts && allowDashMode && !haveMode && /^-[rwxXst]+(,.*)?$/.test(w)) { haveMode = true; continue; }
    if (!endOpts && isOpt(w)) continue;
    if (!haveMode) { haveMode = true; continue; }
    out.push(w);
  }
  return out;
}

function gitConfigReadOnly(ctx, rest, cwd) {
  let hasRead = false, hasWrite = false, fileOut = false, cred = false;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "--") break;
    if (GIT_CFG_READ.has(w)) { hasRead = true; continue; }
    if (GIT_CFG_WRITE.has(w)) { hasWrite = true; continue; }
    if (w === "-f" || w === "--file") {
      const v = rest[++i];
      if (!v) { fileOut = true; continue; }
      const r = resolvePath(ctx, v, cwd);
      if (isCredential(ctx, r, cwd)) cred = true;
      if (!inScope(ctx, r)) fileOut = true;
      continue;
    }
    if (w.startsWith("--file=")) {
      const v = w.slice(7);
      if (!v) { fileOut = true; continue; }
      const r = resolvePath(ctx, v, cwd);
      if (isCredential(ctx, r, cwd)) cred = true;
      if (!inScope(ctx, r)) fileOut = true;
      continue;
    }
    if (w.startsWith("-") && !w.startsWith("--") && w.length > 2) {
      const flags = w.slice(1);
      const fi = flags.indexOf("f");
      const before = fi >= 0 ? flags.slice(0, fi) : flags;
      if (!/^[a-zA-Z]*$/.test(before)) { hasWrite = true; continue; }
      if (before.includes("e")) hasWrite = true;
      if (before.includes("l")) hasRead = true;
      if (fi >= 0) {
        const v = flags.slice(fi + 1) || rest[++i];
        if (!v) { fileOut = true; }
        else {
          const r = resolvePath(ctx, v, cwd);
          if (isCredential(ctx, r, cwd)) cred = true;
          if (!inScope(ctx, r)) fileOut = true;
        }
      }
      continue;
    }
  }
  return { readOnly: hasRead && !hasWrite && !fileOut, cred };
}

function gitCleanDryRun(rest) {
  let dry = false, force = false;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "--") break;
    if (w === "--dry-run" || w === "-n") { dry = true; continue; }
    if (w === "--force" || w === "-f") { force = true; continue; }
    if (w === "-e" || w === "--exclude") { i++; continue; }
    if (w.startsWith("--exclude=")) continue;
    if (w === "-i" || w === "--interactive") { force = true; continue; }
    if (w.startsWith("-") && !w.startsWith("--") && w.length > 2) {
      const flags = w.slice(1);
      const ei = flags.indexOf("e");
      const realFlags = ei >= 0 ? flags.slice(0, ei) : flags;
      if (!/^[a-zA-Z]*$/.test(realFlags)) return false;
      if (realFlags.includes("n")) dry = true;
      if (realFlags.includes("f") || realFlags.includes("i")) force = true;
      if (ei >= 0 && ei === flags.length - 1) i++;
    }
  }
  return dry && !force;
}

function gitRemoteReadOnly(rest) {
  if (rest.length === 0) return true;
  if (rest.every((w) => w === "-v" || w === "--verbose")) return true;
  const [sub, ...args] = rest;
  if (sub === "get-url") {
    const pos = [];
    for (const w of args) {
      if (w === "--push" || w === "--all") continue;
      if (!w || isOpt(w)) return false;
      pos.push(w);
    }
    return pos.length === 1;
  }
  if (sub === "show") {
    const pos = [];
    for (const w of args) {
      if (w === "-n") continue;
      if (!w || isOpt(w)) return false;
      pos.push(w);
    }
    return pos.length >= 1;
  }
  return false;
}

function gitWorktreeReadOnly(rest) {
  if (rest[0] !== "list") return false;
  return rest.slice(1).every((w) => GIT_WT_LIST_FLAGS.has(w));
}

function isShellSyntaxCheck(ctx, base, a, cwd) {
  if (!SYNTAX_CHECK_SHELLS.has(base)) return false;
  let i = 0;
  while (i < a.length && a[i] === "-n") i++;
  if (i === 0 || i >= a.length) return false;
  const files = a.slice(i);
  return files.every((f) => f !== "" && !f.startsWith("-") && !f.startsWith("+") && inScope(ctx, resolvePath(ctx, f, cwd)));
}

function loadApprovedSegments(ctx) {
  if (!ctx.gate) return [];
  try {
    const a = JSON.parse(fs.readFileSync(path.join(ctx.gate, "approved-segments.json"), "utf8"));
    const segs = Array.isArray(a?.segments) ? a.segments : [];
    return segs.filter((s) =>
      s && typeof s === "object" &&
      typeof s.cwd === "string" &&
      Array.isArray(s.words) && s.words.every((w) => typeof w === "string") &&
      Array.isArray(s.redirs) && s.redirs.every((r) => r && typeof r === "object" && typeof r.op === "string" && typeof r.target === "string")
    );
  } catch {
    return [];
  }
}

function segmentEquals(a, b) {
  if (a.cwd !== b.cwd) return false;
  if (a.words.length !== b.words.length) return false;
  for (let i = 0; i < a.words.length; i++) if (a.words[i] !== b.words[i]) return false;
  if (a.redirs.length !== b.redirs.length) return false;
  for (let i = 0; i < a.redirs.length; i++) {
    if (a.redirs[i].op !== b.redirs[i].op || a.redirs[i].target !== b.redirs[i].target) return false;
  }
  return true;
}

// Returns {rules: Set of R ids, whitelisted: bool, credential: bool, protectedWrite: bool, segments: Array}
function analyseShell(ctx, command, workdir) {
  const p = parseShell(command);
  const rules = new Set();
  const canCache = !p.dynamic && !p.background && !p.heredoc;
  const approved = canCache ? loadApprovedSegments(ctx) : [];
  const segments = [];
  let credential = false, protectedWrite = false, whitelisted = true;
  if (!canCache) { rules.add("R8"); whitelisted = false; }
  let cwd = workdir ? resolvePath(ctx, workdir, ctx.worktree) : { lex: ctx.worktree, real: ctx.worktree, variable: false, unresolved: false, hasChecks: false, checks: [] };
  for (const { words, redirs } of p.segments) {
    const segCwd = cwd;
    if (!words.length && !redirs.length) continue;
    const segObj = { cwd: segCwd.lex, words: [...words], redirs: redirs.map((r) => ({ op: r.op, target: r.target })) };
    segments.push(segObj);
    if (!words.length) {
      // redirection only, e.g. "> file"
      if (isCredential(ctx, cwd)) credential = true;
      for (const r of redirs) {
        const t = resolvePath(ctx, r.target, cwd);
        if (isCredential(ctx, t, cwd)) credential = true;
        if (r.op.includes(">") && isProtected(ctx, t, cwd)) protectedWrite = true;
      }
      const segApproved = canCache && !segCwd.unresolved && approved.some((e) => segmentEquals(segObj, e));
      if (!segApproved) {
        for (const r of redirs) {
          const t = resolvePath(ctx, r.target, cwd);
          if (r.op.includes(">") && !inScope(ctx, t)) rules.add("R7");
        }
      }
      continue;
    }
    if (isCredential(ctx, cwd)) credential = true;
    const [cmd, ...a] = words;
    const base = path.basename(cmd);
    for (const w of pathWords(words, redirs)) {
      if (isCredential(ctx, resolvePath(ctx, w, cwd), cwd)) credential = true;
    }
    if (/[~/]/.test(cmd) && isCredential(ctx, resolvePath(ctx, cmd, cwd), cwd)) credential = true;
    const targets = writeTargets([base, ...a], redirs).map((w) => resolvePath(ctx, w, cwd));
    for (const t of targets) {
      if (isCredential(ctx, t, cwd)) credential = true;
      if (isProtected(ctx, t, cwd)) protectedWrite = true;
    }
    let nextCwd = cwd;
    if (base === "cd") {
      const target = a.find((w) => !isOpt(w)) ?? "~";
      nextCwd = resolvePath(ctx, target, cwd);
      if (isCredential(ctx, nextCwd, cwd)) credential = true;
    }
    let gitParsed = null, gitCfg = null;
    if (base === "git") {
      gitParsed = gitSub(a);
      if (gitParsed.sub === "config") {
        let gitCwd = cwd;
        for (const d of gitParsed.cdirs) gitCwd = resolvePath(ctx, d, gitCwd);
        gitCfg = gitConfigReadOnly(ctx, gitParsed.rest, gitCwd);
        if (gitCfg.cred) credential = true;
      }
    }
    const segApproved = canCache && !segCwd.unresolved && !isR8Segment(base, a) && approved.some((e) => segmentEquals(segObj, e));
    if (segApproved) {
      if (base === "cd") cwd = nextCwd;
      continue;
    }
    const hadR7 = rules.has("R7");
    for (const t of targets) {
      if (!inScope(ctx, t) && !isOpencodeTmpWrite(t)) rules.add("R7");
    }
    let ok = false; // whitelisted segment
    if (base === "cd") {
      cwd = nextCwd;
      if (!inScope(ctx, cwd)) rules.add("R7");
      ok = true;
    } else if (base === "ssh" || base === "scp" || base === "sftp" || base === "slogin") {
      rules.add("R4");
    } else if (base === "rsync") {
      if (a.some((w, i) => (!isOpt(w) && /^[^/]*:/.test(w)) || ((w === "-e" || w === "--rsh") && /ssh/.test(a[i + 1] || "")) || /^--rsh=.*ssh/.test(w))) rules.add("R4");
    } else if (base === "git") {
      const g = gitParsed;
      const sub = g.sub;
      if (["push", "switch"].includes(sub)) rules.add("R5");
      else if (sub === "remote") {
        if (gitRemoteReadOnly(g.rest)) ok = true; else rules.add("R5");
      } else if (sub === "worktree") {
        if (gitWorktreeReadOnly(g.rest)) ok = true; else rules.add("R5");
      } else if (sub === "config") {
        if (gitCfg.readOnly) ok = true; else rules.add("R5");
      } else if (sub === "clean") {
        if (gitCleanDryRun(g.rest)) ok = true; else rules.add("R5");
      } else if (sub === "reset" && g.rest.includes("--hard")) rules.add("R5");
      else if (sub === "checkout" && !g.rest.includes("--")) rules.add("R5");
      else if (["status", "diff", "log", "show", "add"].includes(sub)) ok = !g.rest.some((w) => w === "--output" || w.startsWith("--output="));
      else if (sub === "clone" || sub === "fetch") ok = true;
      for (const d of g.cdirs) if (!inScope(ctx, resolvePath(ctx, d, cwd))) { ok = false; rules.add("R7"); }
    } else if (R6_CMDS.has(base)) {
      rules.add("R6");
    } else if (base === "chmod" || base === "chown" || base === "chgrp") {
      if (targets.some((t) => !inScope(ctx, t))) { rules.add("R6"); if (!hadR7) rules.delete("R7"); }
      else if (base === "chmod" && targets.length > 0) ok = true;
    } else if (SHELLS.has(base)) {
      if (a.some((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w))) rules.add("R8");
      else if (isShellSyntaxCheck(ctx, base, a, cwd)) ok = true;
    } else if (R8_CMDS.has(base)) {
      rules.add("R8");
    } else if (NET_CMDS.has(base)) {
      rules.add("R12");
    } else if (base === "curl") {
      if (curlUploads(a)) rules.add("R12"); else ok = true;
    } else if (base === "wget") {
      if (a.some((w) => /^--(post-file|body-file)(=|$)/.test(w))) rules.add("R12"); else ok = true;
    } else if (["npm", "pnpm", "yarn"].includes(base)) {
      const sub = nonOpts(a)[0];
      const global = a.some((w) => w === "-g" || w === "--global" || w === "--location=global");
      const prefixOut = prefixOutside(ctx, a, cwd);
      if (["install", "i", "add"].includes(sub) && (global || prefixOut)) rules.add("R9");
      else if (base === "npm" && ["install", "i", "test"].includes(sub)) ok = true;
    } else if (base === "pip" || base === "pip3") {
      pipCheck(ctx, a, cwd, rules) && (ok = true);
    } else if (isPython(base)) {
      let i = 0;
      while (i < a.length && /^-[BuqsEI]+$/.test(a[i])) i++; // flags that change nothing outside
      const pa = a.slice(i);
      if (isPythonInline(a)) rules.add("R8");
      else if (pa.length === 1 && (pa[0] === "--version" || pa[0] === "-V")) ok = true;
      else if (pa[0] === "-m" && pa[1] === "pip") pipCheck(ctx, pa.slice(2), cwd, rules) && (ok = true);
      else if (pa[0] === "-m" && (pa[1] === "pytest" || pa[1] === "unittest")) ok = true;
      else if (pa[0] === "-m" && pa[1] && PY_MOD_RE.test(pa[1])) {
        const top = pa[1].split(".")[0];
        const cands = [resolvePath(ctx, `${top}.py`, cwd), resolvePath(ctx, path.join(top, "__init__.py"), cwd)];
        if (cands.some((r) => inScope(ctx, r) && isFile(r.real))) ok = true;
      } else if (pa[0] && !isOpt(pa[0]) && inScope(ctx, resolvePath(ctx, pa[0], cwd))) ok = true;
    } else if (base === "pytest") {
      ok = true;
    } else if (base === "go") {
      if (a[0] === "install") rules.add("R9");
      else ok = ["build", "test", "vet", "get"].includes(a[0]);
    } else if (base === "cargo") {
      if (a[0] === "install") rules.add("R9");
    } else if (base === "find") {
      ok = !a.some((w) => FIND_BAD.has(w));
    } else if (base === "sed") {
      const sc = sedScripts(a);
      ok = sc !== null && !sc.some(sedDangerous);
    } else if (READ_CMDS.has(base) || FILE_CMDS.has(base)) {
      ok = true;
    }
    if (ctx.inplace) {
      if ((base === "rm" || base === "mv") && targets.some((t) => inScope(ctx, t))) rules.add("R10");
      if (base === "cp" && targets.some((t) => inScope(ctx, t) && exists(t.real))) rules.add("R10");
      for (const r of redirs) {
        if (r.op.endsWith(">") && !r.op.endsWith(">>")) {
          const t = resolvePath(ctx, r.target, cwd);
          if (inScope(ctx, t) && exists(t.real)) rules.add("R10");
        }
      }
    }
    if (!ok) whitelisted = false;
  }
  if (/\.ssh|\.gnupg|\.cloudflared|secrets\//.test(command)) rules.add("R11");
  return { rules, whitelisted, credential, protectedWrite, segments: canCache && !rules.has("R8") ? segments : [] };
}

const isOpencodeTmpWrite = (t) => isOpencodeTmp(t);
const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

function sedDangerous(script) {
  // the w/W (write file) and e (execute) commands, and the s///w, s///e flags
  if (/(^|[;{}\n\s])[wWe](\s|$|;)/.test(script)) return true;
  const m = /^\s*s(.)/.exec(script);
  if (m) {
    const d = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const flags = new RegExp("^\\s*s" + d + "(?:\\\\.|[^" + d + "])*" + d + "(?:\\\\.|[^" + d + "])*" + d + "([a-zA-Z0-9]*)").exec(script);
    if (flags && /[ewW]/.test(flags[1])) return true;
  }
  return false;
}

function curlUploads(a) {
  const dataOpts = new Set(["-d", "--data", "--data-binary", "--data-ascii", "--data-raw", "--data-urlencode", "--json"]);
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === "-T" || w === "--upload-file" || w.startsWith("--upload-file=") || /^-T./.test(w)) return true;
    if (dataOpts.has(w)) { const v = a[i + 1] || ""; if (v.startsWith("@") || (w === "--data-urlencode" && /^[^=]*@/.test(v))) return true; i++; continue; }
    if (/^--(data|data-binary|data-ascii|data-urlencode|json)=@/.test(w) || /^-d@/.test(w)) return true;
    if (w === "-F" || w === "--form") { const v = a[i + 1] || ""; if (/[@<]/.test(v)) return true; i++; continue; }
    if (/^--form=.*[@<]/.test(w) || /^-F.*[@<]/.test(w)) return true;
  }
  return false;
}

function prefixOutside(ctx, a, cwd) {
  for (let i = 0; i < a.length; i++) {
    let v = null;
    if (a[i] === "--prefix" || a[i] === "--target") v = a[i + 1];
    else if (a[i].startsWith("--prefix=") || a[i].startsWith("--target=")) v = a[i].split("=").slice(1).join("=");
    if (v != null && !inScope(ctx, resolvePath(ctx, v, cwd))) return true;
  }
  return false;
}

function pipCheck(ctx, a, cwd, rules) {
  if (nonOpts(a)[0] !== "install") return false;
  if (a.some((w) => w === "--user" || w === "--break-system-packages") || prefixOutside(ctx, a, cwd)) { rules.add("R9"); return false; }
  return true;
}

// --------------------------------------------------------------- classify ---

const R = (rule, extra = {}) => ({ result: "review", rule, ...extra });
const ALLOW = (rule) => ({ result: "allow", rule });
const DENY = (rule, message) => ({ result: "deny", rule, message });

function pickReview(rules) {
  const list = [...rules].sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)));
  const must = list.find((r) => MUST_ESCALATE.has(r));
  return { rule: must || list[0], rules: list };
}

function loadAllow(ctx) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(ctx.gate, "allow.json"), "utf8"));
    const pats = Array.isArray(a) ? a : Array.isArray(a?.patterns) ? a.patterns : [];
    return pats.map((p) => (typeof p === "string" ? p : p?.pattern)).filter((p) => typeof p === "string" && p);
  } catch {
    return [];
  }
}

function credMsg() {
  return "blocked by the basalt gate (H1): credentials are off limits for this task. Do not try other ways to reach them; finish the task without them, or explain in your final report.";
}
function protMsg() {
  return "blocked by the basalt gate (H2): this path holds git hooks/config or basalt's own state and settings, which the task may not change.";
}

// Classify one permission request. input: {action, resources, metadata}; call:
// {tool, input} from tool.execute.before when known.
function classify(ctx, input, call) {
  if (!ctx.ok) return DENY("H3", "blocked by the basalt gate (H3): the gate is not configured (" + ctx.missing.join(", ") + "); every request is denied.");
  const action = String(input.action || "");
  const resources = (input.resources || []).map(String);
  const cmdline = action === "shell" ? (call?.input?.command ?? resources.join(" && ")) : null;
  const workdir = action === "shell" ? call?.input?.workdir : undefined;

  // H1, H2
  if (action === "shell") {
    const an = analyseShell(ctx, cmdline, workdir);
    if (an.credential) return DENY("H1", credMsg());
    if (an.protectedWrite) return DENY("H2", protMsg());
    if (uMatch(ctx, action, cmdline, resources)) return ALLOW("U1");
    if (workdir && !inScope(ctx, resolvePath(ctx, workdir, ctx.worktree))) an.rules.add("R3");
    const segExtra = an.segments.length ? { segments: an.segments } : {};
    if (an.rules.size) return R(pickReview(an.rules).rule, { rules: pickReview(an.rules).rules, ...segExtra });
    if (an.whitelisted) return ALLOW("P2");
    return R("R13", segExtra);
  }

  const base = metaRoot(ctx, input, call);
  const baseR = resolvePath(ctx, base, ctx.worktree);
  const paths = pathResources(action, resources, base);
  const rs = paths.map((p) => resolvePath(ctx, p, baseR));
  if (rs.some((r) => isCredential(ctx, r, baseR))) return DENY("H1", credMsg());
  if ((action === "edit" || action === "write") && rs.some((r) => isProtected(ctx, r, baseR))) return DENY("H2", protMsg());
  if (uMatch(ctx, action, null, resources)) return ALLOW("U1");

  switch (action) {
    case "external_directory": {
      if (rs.every((r) => isUsr(r) || isOpencodeTmp(r) || isCache(ctx, r) || [...ctx.allowedDirs].some((d) => under(r.lex, d)))) {
        return ALLOW(rs.every((r) => isUsr(r)) ? "P3" : rs.every((r) => isOpencodeTmp(r)) ? "P5" : rs.every((r) => isCache(ctx, r)) ? "P7" : "P6");
      }
      return R("R1");
    }
    case "edit":
    case "write": {
      const isWrite = call?.tool === "write" || action === "write";
      if (rs.every((r) => isOpencodeTmp(r))) return ALLOW("P5");
      if (!rs.every((r) => inScope(ctx, r))) return R("R2");
      if (ctx.inplace && isWrite && rs.some((r) => exists(r.real))) return R("R10");
      return ALLOW("P1");
    }
    case "read": {
      if (rs.every((r) => inScope(ctx, r))) return ALLOW("P1");
      if (rs.every((r) => isUsr(r))) return ALLOW("P3");
      if (rs.every((r) => isOpencodeTmp(r))) return ALLOW("P5");
      if (rs.every((r) => isCache(ctx, r))) return ALLOW("P7");
      if (rs.every((r) => [...ctx.allowedDirs].some((d) => under(r.lex, d) || under(r.real, d)))) return ALLOW("P6");
      return R("R13");
    }
    case "glob":
    case "grep": {
      const root = resolvePath(ctx, base, ctx.worktree);
      if (inScope(ctx, root)) return ALLOW("P4");
      if (isCache(ctx, root)) return ALLOW("P7");
      return R("R13");
    }
    case "webfetch":
    case "subagent":
    case "task":
      return ALLOW("P4");
    default:
      return R("R13");
  }
}

// Base directory for relative resources: glob/grep give metadata.root or a path argument.
function metaRoot(ctx, input, call) {
  const m = input.metadata || {};
  const p = m.root || m.path || call?.input?.path || call?.input?.cwd;
  return p ? resolvePath(ctx, p, ctx.worktree).lex : ctx.worktree;
}

function pathResources(action, resources, base) {
  if (action === "external_directory") return resources.map(dirOfPattern);
  if (action === "glob" || action === "grep") return [base];
  if (["read", "edit", "write"].includes(action)) return resources;
  return [];
}

function uMatch(ctx, action, cmdline, resources) {
  const pats = loadAllow(ctx);
  if (!pats.length) return false;
  if (action === "shell") return pats.some((p) => globMatch(p, cmdline));
  return resources.length > 0 && resources.every((r) => pats.some((p) => globMatch(p, r)));
}

// Tool layer (spec/gate.md §3.1).
function toolRule(ctx, tool) {
  if (!ctx.ok) return { result: "deny", rule: "H3" };
  const t = ctx.tools || {};
  let v = Object.prototype.hasOwnProperty.call(t, tool) ? t[tool] : undefined;
  if (v === undefined) {
    for (const [k, val] of Object.entries(t)) if (k.includes("*") && globMatch(k, tool)) { v = val; break; }
  }
  if (v === "allow") return { result: "allow", rule: null };
  if (v === "review") return { result: "review", rule: "R14" };
  return { result: "deny", rule: "H4" };
}

// ------------------------------------------------------------ supervisor ---

function procStart(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return s.slice(s.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return null;
  }
}

function supervisorAlive(spec) {
  const [pidS, start] = String(spec).split(":");
  const pid = Number(pidS);
  if (!pid) return false;
  if (fs.existsSync("/proc/self/stat")) {
    const st = procStart(pid);
    return st !== null && (!start || st === start);
  }
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// ------------------------------------------------------------------ files ---

function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function cut(v, n) {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? s.slice(0, n) + "…[truncated]" : s;
}

function audit(ctx, rec) {
  try {
    fs.appendFileSync(path.join(ctx.gate, "audit.jsonl"), JSON.stringify({
      seq: rec.seq ?? null, time: new Date().toISOString(), layer: rec.layer, rule: rec.rule ?? null,
      action: rec.action, resources: cut(rec.resources ?? [], AUDIT_RES_MAX), result: rec.result, by: rec.by,
      waited_ms: rec.waited_ms ?? 0, note: rec.note ?? null,
    }) + "\n");
  } catch { /* the gate dir is gone: nothing to record into */ }
}

function nextSeqFactory(ctx) {
  let max = 0;
  for (const d of ["pending", "done", "decisions"]) {
    try {
      for (const f of fs.readdirSync(path.join(ctx.gate, d))) { const n = parseInt(f, 10); if (n > max) max = n; }
    } catch { /* missing dir */ }
  }
  return () => ++max;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Write a pending request and wait for its decision (spec/gate.md §3.2).
async function review(ctx, state, req) {
  const seq = state.nextSeq();
  const start = Date.now();
  const pend = path.join(ctx.gate, "pending");
  const decFile = path.join(ctx.gate, "decisions", `${seq}.json`);
  fs.mkdirSync(pend, { recursive: true });
  fs.mkdirSync(path.join(ctx.gate, "decisions"), { recursive: true });
  fs.mkdirSync(path.join(ctx.gate, "done"), { recursive: true });
  const record = { seq, time: new Date().toISOString(), ...req };
  const finish = (decision) => {
    const waited = Date.now() - start;
    try { fs.renameSync(path.join(pend, `${seq}.json`), path.join(ctx.gate, "done", `${seq}.json`)); } catch { /* already moved */ }
    audit(ctx, { seq, layer: req.layer, rule: req.rule, action: req.action, resources: req.resources, result: decision.decision, by: decision.by, waited_ms: waited, note: decision.note ?? decision.message ?? null });
    return decision;
  };
  if (!supervisorAlive(ctx.supervisor)) {
    writeAtomic(path.join(pend, `${seq}.json`), JSON.stringify(record, null, 2));
    return finish(offline());
  }
  writeAtomic(path.join(pend, `${seq}.json`), JSON.stringify(record, null, 2));
  let lastCheck = Date.now();
  for (;;) {
    let dec = null;
    try { dec = JSON.parse(fs.readFileSync(decFile, "utf8")); } catch (e) {
      if (e.code !== "ENOENT") { /* half written: retry next round */ }
    }
    if (dec && (dec.decision === "allow" || dec.decision === "deny")) return finish(dec);
    if (Date.now() - lastCheck >= SUPERVISOR_CHECK_MS) {
      lastCheck = Date.now();
      if (!supervisorAlive(ctx.supervisor)) {
        const d = offline();
        try { writeAtomic(decFile, JSON.stringify(d)); } catch { /* ignore */ }
        return finish(d);
      }
    }
    await sleep(POLL_MS);
  }
}

function offline() {
  return {
    decision: "deny", by: "supervisor-offline",
    message: "The supervising Claude Code is offline, so this request cannot be approved. Complete the task another way, or explain in your final report what you needed.",
    note: "supervisor offline",
  };
}

function diffOf(input) {
  const files = input?.metadata?.files;
  if (!Array.isArray(files)) return undefined;
  const d = files.map((f) => f.patch || "").join("\n");
  return d.length > DIFF_MAX ? d.slice(0, DIFF_MAX) + "\n…[diff truncated at 8 KB]" : d;
}

function denyMessage(dec, rule) {
  // A fixed prefix tells the model the text comes from the gate, not from a file or a page.
  if (dec.by === "supervisor-offline") return `denied by the basalt gate (${rule}): ${dec.message}`;
  return dec.message
    ? `denied by the basalt gate (${rule}, decided by ${dec.by}). Instruction from the supervisor: ${dec.message}`
    : `denied by the basalt gate (${rule}, decided by ${dec.by}).`;
}

// ------------------------------------------------------------------ hooks ---

function makeHandlers(ctx) {
  const state = { nextSeq: ctx.ok ? nextSeqFactory(ctx) : () => 0 };

  async function onTool(input) {
    const tool = String(input.tool || "");
    try {
      if (input.id) ctx.calls.set(input.id, { tool, input: input.input || {} });
      if (ctx.calls.size > 2000) ctx.calls.delete(ctx.calls.keys().next().value);
      const t = toolRule(ctx, tool);
      if (t.result === "allow") return;
      if (t.result === "deny") {
        const msg = t.rule === "H3"
          ? "blocked by the basalt gate (H3): the gate is not configured; no tool may run."
          : `blocked by the basalt gate (H4): the tool "${tool}" is not enabled for delegated tasks. Use the other tools (read, edit, write, shell, glob, grep) instead.`;
        audit(ctx, { layer: "tool", rule: t.rule, action: tool, resources: [cut(input.input ?? {}, AUDIT_RES_MAX)], result: "deny", by: "rule" });
        throw new GateError(msg);
      }
      const dec = await review(ctx, state, {
        layer: "tool", rule: "R14", action: tool, resources: [cut(input.input ?? {}, 4000)], tool, input: input.input ?? {},
      });
      if (dec.decision !== "allow") throw new GateError(denyMessage(dec, "R14"));
    } catch (e) {
      if (e instanceof GateError) throw e;
      audit(ctx, { layer: "tool", rule: null, action: tool, resources: [], result: "deny", by: "error", note: String(e?.stack || e) });
      throw new GateError("blocked by the basalt gate: internal error while checking this tool call.");
    }
  }

  async function onPermission(input) {
    const action = String(input.action || "");
    const resources = input.resources || [];
    try {
      const call = input.source?.id ? ctx.calls.get(input.source.id) : undefined;
      const c = classify(ctx, input, call);
      if (c.result === "allow" || c.result === "deny") {
        input.effect = c.result;
        if (c.result === "deny") input.message = c.message;
        audit(ctx, { layer: "permission", rule: c.rule, action, resources: call?.input?.command ? [call.input.command] : resources, result: c.result, by: "rule" });
        if (c.result === "allow" && action === "external_directory" && c.rule === "U1") resources.forEach((r) => ctx.allowedDirs.add(dirOfPattern(r)));
        return;
      }
      const req = {
        layer: "permission", rule: c.rule, action, resources,
        ...(c.rules && c.rules.length > 1 ? { rules: c.rules } : {}),
        ...(call ? { tool: call.tool, input: call.input } : {}),
        ...(action === "shell" ? { workdir: call?.input?.workdir || ctx.worktree } : {}),
        ...(c.segments && c.segments.length ? { segments: c.segments } : {}),
        ...(diffOf(input) !== undefined ? { diff: diffOf(input) } : {}),
      };
      const dec = await review(ctx, state, req);
      input.effect = dec.decision === "allow" ? "allow" : "deny";
      if (input.effect === "deny") input.message = denyMessage(dec, c.rule);
      else if (action === "external_directory") resources.forEach((r) => ctx.allowedDirs.add(dirOfPattern(r)));
    } catch (e) {
      input.effect = "deny";
      input.message = "blocked by the basalt gate: internal error while checking this request.";
      audit(ctx, { layer: "permission", rule: null, action, resources, result: "deny", by: "error", note: String(e?.stack || e) });
    }
  }

  return { onTool, onPermission };
}

class GateError extends Error {}

function writeReady(ctx) {
  if (!ctx.gate) return;
  try {
    fs.mkdirSync(ctx.gate, { recursive: true });
    writeAtomic(path.join(ctx.gate, "ready"), JSON.stringify({ version: VERSION, pid: process.pid, ok: ctx.ok, missing: ctx.missing, time: new Date().toISOString() }) + "\n");
  } catch { /* nowhere to write */ }
}

export default {
  id: "basalt-gate",
  setup(api) {
    const ctx = makeContext();
    writeReady(ctx); // gate/ready (spec/gate.md §2)
    const h = makeHandlers(ctx);
    api.tool.hook("execute.before", h.onTool);
    api.permission.hook("evaluate", h.onPermission);
  },
};

// Test access (the plugin loader sees only the default export).
if (process.env.BASALT_GATE_TEST === "1") {
  globalThis.__basaltGate = { makeContext, classify, toolRule, parseShell, analyseShell, makeHandlers, supervisorAlive, procStart, globMatch, GateError, VERSION };
}
