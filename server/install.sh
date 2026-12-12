#!/usr/bin/env bash
# Install (or update) the basalt and cloudflared systemd user services.
# Usage: server/install.sh            install, enable and (re)start both services
#        server/install.sh --no-start install and enable only
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

need() { [[ -e "$1" ]] || { echo "missing: $1 ($2)" >&2; exit 1; }; }
need "$REPO/basalt/bin/basalt"                    "build basalt first"
need "$REPO/models/Qwen4-35B-A3B-NVFP4.basalt"    "download the model"
need "$REPO/secrets/basalt-api-key"               "generate the API key"
need "$REPO/basalt/.venv/bin/python"              "create basalt/.venv"
need /usr/local/bin/cloudflared                   "install cloudflared"
need "$REPO/server/cloudflared.yml"               "tunnel config"

mkdir -p "$UNIT_DIR"
for u in basalt.service cloudflared.service; do
  sed "s|@REPO@|$REPO|g" "$REPO/server/$u" > "$UNIT_DIR/basalt-worker-$u"
  echo "installed $UNIT_DIR/basalt-worker-$u"
done
# keep the cloudflared unit's ordering pointing at the renamed basalt unit
sed -i 's|After=network-online.target basalt.service|After=network-online.target basalt-worker-basalt.service|' \
  "$UNIT_DIR/basalt-worker-cloudflared.service"

systemctl --user daemon-reload
systemctl --user enable basalt-worker-basalt.service basalt-worker-cloudflared.service

# start at boot without a login session
if [[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]]; then
  loginctl enable-linger "$USER" || echo "warning: could not enable linger; run: sudo loginctl enable-linger $USER" >&2
fi

if [[ "${1:-}" != "--no-start" ]]; then
  systemctl --user restart basalt-worker-basalt.service basalt-worker-cloudflared.service
  echo "started; basalt needs about 90 s to load: journalctl --user -u basalt-worker-basalt -f"
fi
