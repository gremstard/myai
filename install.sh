#!/usr/bin/env bash
# Installs or updates MyAI on Debian. Run as your normal user: ./install.sh
set -euo pipefail

NAME=myai.local
APP=/opt/myai
DATA="$HOME/.local/share/myai"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALLOW_SLEEP=0
[[ "${1:-}" == --allow-sleep ]] && ALLOW_SLEEP=1

step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }

[[ $EUID -ne 0 ]] || die "Run this as your normal user, not root. It asks for sudo when needed."
command -v apt-get >/dev/null || die "This installer is for Debian and systems based on it."
command -v sudo >/dev/null && sudo -v || die "Your user can't use sudo yet. Run this, then restart the PC:
  su -c 'apt-get install -y sudo && /usr/sbin/usermod -aG sudo $USER'"

step "Installing system packages"
sudo apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q nodejs npm build-essential python3 openssl curl ca-certificates git iproute2 avahi-daemon libnss-mdns
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || die "MyAI needs Node.js 20 or newer. This system has $(node -v)."

if ! systemctl is-active --quiet myai; then
  for port in 80 443; do
    [[ -z "$(ss -Hltn "sport = :$port")" ]] || die "Another program already uses port $port. Stop it first. To see which: sudo ss -ltnp 'sport = :$port'"
  done
fi

export PATH="$HOME/.local/bin:$PATH"
if ! command -v claude >/dev/null; then
  step "Installing Claude Code"
  curl -fsSL https://claude.ai/install.sh | bash
fi

step "Building MyAI"
cd "$SRC"
npm ci --omit=dev --no-fund --no-audit
node -e 'import("node-pty").then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); })' || die "The terminal part did not build. See the messages above."

step "Setting up"
mkdir -p "$DATA" && chmod 700 "$DATA"
bash scripts/make-cert.sh "$DATA/certs" "$NAME"

# Copy next to the old version, then swap, so a failed copy breaks nothing.
sudo rm -rf "$APP.new"
sudo mkdir -p "$APP.new"
sudo cp -r package.json server bin public node_modules "$APP.new/"
sudo chown -R root:root "$APP.new"
sudo chmod -R u=rwX,go=rX "$APP.new"
sudo rm -rf "$APP.old"
if [[ -d $APP ]]; then sudo mv "$APP" "$APP.old"; fi
sudo mv "$APP.new" "$APP"
sudo rm -rf "$APP.old"
printf '#!/bin/sh\nexec node %s/bin/myai.js "$@"\n' "$APP" | sudo tee /usr/local/bin/myai >/dev/null
sudo chmod 755 /usr/local/bin/myai

# Lets a normal user open ports 80 and 443, so MyAI never runs as root.
echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee /etc/sysctl.d/60-myai.conf >/dev/null
sudo sysctl -q -p /etc/sysctl.d/60-myai.conf

# Announce this PC as myai.local on the home network.
sudo sed -i -E "s/^#?host-name=.*/host-name=${NAME%.local}/" /etc/avahi/avahi-daemon.conf
sudo systemctl enable -q avahi-daemon
sudo systemctl restart avahi-daemon || echo "Could not start avahi, so $NAME may not be found. See: journalctl -u avahi-daemon"

if command -v ufw >/dev/null && sudo ufw status | grep -q '^Status: active'; then
  sudo ufw allow 80,443/tcp >/dev/null
fi

if [[ $ALLOW_SLEEP -eq 0 ]]; then
  sudo systemctl mask -q sleep.target suspend.target hibernate.target hybrid-sleep.target
fi

sudo tee /etc/systemd/system/myai.service >/dev/null <<EOF
[Unit]
Description=MyAI
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=$HOME
Environment=NODE_ENV=production
Environment=MYAI_NAME=$NAME
Environment="PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
ExecStart=/usr/bin/node $APP/server/main.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

has_password() { node -e 'const f=process.argv[1]+"/auth.json",fs=require("fs");process.exit(fs.existsSync(f)&&JSON.parse(fs.readFileSync(f)).passwords[process.argv[2]]?0:1)' "$DATA" "$1"; }
if [[ -t 0 ]]; then
  if ! has_password user; then
    step "Choose YOUR password (10 characters or more). It gives full control of this PC, so make it a strong one."
    until myai set-password user; do :; done
  fi
  if ! has_password agent; then
    step "Choose the CLAUDE password. A Claude on another device signs in with it. It can only reach connected chats."
    until myai set-password claude; do :; done
  fi
fi

step "Starting"
sudo systemctl daemon-reload
sudo systemctl enable -q myai
sudo systemctl restart myai
for _ in $(seq 20); do
  if curl -fsS --cacert "$DATA/certs/ca.crt" https://localhost/ -o /dev/null 2>/dev/null; then ok=1; break; fi
  sleep 1
done
[[ "${ok:-}" == 1 ]] || die "MyAI did not start. See: journalctl -u myai -n 50"

if has_password agent; then
  myai link
  claude mcp get myai >/dev/null 2>&1 || claude mcp add --scope user myai -- /usr/local/bin/myai mcp >/dev/null || echo "Could not add MyAI to Claude Code. Later, run: claude mcp add --scope user myai -- myai mcp"
fi

step "Done. Open https://$NAME on any device on your network."
echo "The browser warns about the certificate the first time. That is expected; the README explains it."
[[ $ALLOW_SLEEP -eq 1 ]] || echo "Sleep is turned off so you can always reach this PC."
has_password user || echo "Next, set your password: myai set-password user"
[[ -f "$HOME/.claude/.credentials.json" ]] || echo "Next, sign in to Claude: run 'claude' here and follow the steps."
