#!/usr/bin/env python3
"""Drive a long-lived Claude Code session in SDK mode (the mode the desktop app
uses) for the gate's Claude Code acceptance tests (T14, T16, T27, T28).

    sdk-session.py DIR [claude args...]

DIR gets: in.fifo (write one user message per line; "QUIT" ends the session),
events.log (compact, human-readable), raw.jsonl (every event).
"""
import json
import os
import subprocess
import sys
import threading
import time

d = sys.argv[1]
os.makedirs(d, exist_ok=True)
fifo = os.path.join(d, "in.fifo")
if not os.path.exists(fifo):
    os.mkfifo(fifo)
log = open(os.path.join(d, "events.log"), "a", buffering=1)
raw = open(os.path.join(d, "raw.jsonl"), "a", buffering=1)
cmd = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"] + sys.argv[2:]
p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
log.write(f"{time.strftime('%T')} started pid {p.pid}: {' '.join(cmd)}\n")


def short(s, n=400):
    s = str(s).replace("\n", "\\n")
    return s if len(s) <= n else s[:n] + "…"


def reader():
    for line in p.stdout:
        raw.write(line)
        t = time.strftime("%T")
        try:
            o = json.loads(line)
        except ValueError:
            log.write(f"{t} RAW {short(line)}\n")
            continue
        ty, st = o.get("type"), o.get("subtype")
        if ty == "system" and st == "init":
            log.write(f"{t} INIT model={o.get('model')} plugins={[x['name'] for x in o.get('plugins', [])]} skills={[s for s in o.get('skills', []) if 'basalt' in s]}\n")
        elif ty == "system" and st in ("thinking_tokens",):
            continue
        elif ty == "system":
            log.write(f"{t} SYSTEM {st} {short({k: v for k, v in o.items() if k not in ('type', 'subtype', 'uuid', 'session_id')}, 600)}\n")
        elif ty == "assistant":
            for c in o["message"]["content"]:
                if c["type"] == "text" and c["text"].strip():
                    log.write(f"{t} CLAUDE: {short(c['text'], 1500)}\n")
                elif c["type"] == "tool_use":
                    log.write(f"{t} TOOL {c['name']}: {short(json.dumps(c['input'], ensure_ascii=False), 700)}\n")
        elif ty == "user":
            for c in o["message"].get("content", []) if isinstance(o["message"].get("content"), list) else []:
                if c.get("type") == "tool_result":
                    content = c.get("content")
                    if isinstance(content, list):
                        content = " ".join(x.get("text", "") for x in content if isinstance(x, dict))
                    log.write(f"{t} RESULT{' (error)' if c.get('is_error') else ''}: {short(content, 900)}\n")
                elif c.get("type") == "text":
                    log.write(f"{t} USER-INJECT: {short(c.get('text'), 600)}\n")
        elif ty == "result":
            log.write(f"{t} === TURN END ({st}, {o.get('num_turns')} turns, ${o.get('total_cost_usd')})\n")
        else:
            log.write(f"{t} {ty} {short(o, 300)}\n")
    log.write(f"{time.strftime('%T')} claude exited {p.wait()}\n")


threading.Thread(target=reader, daemon=True).start()
while p.poll() is None:
    with open(fifo) as f:
        for line in f:
            line = line.rstrip("\n")
            if line == "QUIT":
                p.stdin.close()
                p.wait(60)
                sys.exit(0)
            if line:
                log.write(f"{time.strftime('%T')} >>> USER: {line}\n")
                p.stdin.write(json.dumps({"type": "user", "message": {"role": "user", "content": line}}) + "\n")
                p.stdin.flush()
