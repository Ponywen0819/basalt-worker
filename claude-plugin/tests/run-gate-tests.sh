#!/usr/bin/env bash
# Run the gate plugin's unit tests with the Bun runtime bundled in opencode.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
oc=${OPENCODE_BIN:-$(command -v opencode || echo "$HOME/.opencode/bin/opencode")}
cd "$here"
if command -v bun >/dev/null 2>&1; then exec bun test gate.test.js "$@"; fi
BUN_BE_BUN=1 exec "$oc" test gate.test.js "$@"
