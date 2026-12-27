#!/usr/bin/env bash
# Installs or updates MyAI on Ubuntu. Run as your normal user: ./install.sh
#   --allow-sleep  leave the PC's sleep settings alone
#   --auto-login   open the desktop by itself after a restart, so you can always control the screen
set -euo pipefail

NAME=myai.local
APP=/opt/myai
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALLOW_SLEEP=0 AUTO_LOGIN=0 FOR=""
for arg in "$@"; do
  case $arg in
    --allow-sleep) ALLOW_SLEEP=1 ;;
    --auto-login) AUTO_LOGIN=1 ;;
    --for=*) FOR=${arg#--for=} ;;  # used by the Update button, which already runs as root
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }

# "sudo" is for the system, "me" for everything that belongs to the user.
if [[ $EUID -eq 0 && -n $FOR ]]; then
  USER=$FOR HOME=$(getent passwd "$FOR" | cut -d: -f6)
  export USER HOME
  sudo() { env "$@"; }
  me() { runuser -u "$USER" -- env "$@"; }
else
  [[ $EUID -ne 0 ]] || die "Run this as your normal user, not root. It asks for sudo when needed."
  me() { "$@"; }
fi
DATA="$HOME/.local/share/myai"
command -v apt-get >/dev/null || die "This installer is for Ubuntu and systems like it."
sudo true || die "Your user can't use sudo yet. Run this, then restart the PC:
  su -c 'apt-get install -y sudo && /usr/sbin/usermod -aG sudo $USER'"

if grep -q /casper/ /proc/cmdline; then
  die "This is the Xubuntu installer's trial desktop, and nothing here is kept. Install Xubuntu first, restart, then run this again."
fi

step "Installing system packages"
# Xubuntu's installer can leave its own disc behind as a place to get packages, which makes every update fail.
for f in $(grep -lE '^[^#]*(file:/+cdrom|cdrom:)' /etc/apt/sources.list /etc/apt/sources.list.d/*.{list,sources} 2>/dev/null || true); do
  echo "Turning off the leftover installer disc in $f"
  case $f in
    *.sources) sudo mv "$f" "$f.disabled" ;;
    *) sudo sed -i -E '/cdrom/ s/^[[:space:]]*deb/# &/' "$f" ;;
  esac
done
sudo apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q nodejs npm build-essential python3 openssl curl ca-certificates git iproute2 avahi-daemon libnss-mdns avahi-utils x11vnc scrot
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q openrgb || echo "OpenRGB could not be installed, so light control won't work. Everything else will."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || die "MyAI needs Node.js 20 or newer. This system has $(node -v)."

if ! systemctl is-active --quiet myai; then
  for port in 80 443; do
    [[ -z "$(ss -Hltn "sport = :$port")" ]] || die "Another program already uses port $port. Stop it first. To see which: sudo ss -ltnp 'sport = :$port'"
  done
fi

export PATH="$HOME/.local/bin:$PATH"
if [[ ! -x $HOME/.local/bin/claude ]] && ! command -v claude >/dev/null; then
  step "Installing Claude Code"
  curl -fsSL https://claude.ai/install.sh | me bash
fi

step "Building MyAI"
cd "$SRC"
me npm ci --omit=dev --no-fund --no-audit
me node -e 'import("node-pty").then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); })' || die "The terminal part did not build. See the messages above."

step "Setting up"
me mkdir -p "$DATA" && me chmod 700 "$DATA"
me bash scripts/make-cert.sh "$DATA/certs" "$NAME"

# Copy next to the old version, then swap, so a failed copy breaks nothing.
sudo rm -rf "$APP.new"
sudo mkdir -p "$APP.new"
sudo cp -r package.json server bin public hardware node_modules "$APP.new/"
# What the Update button compares and pulls.
if version=$(me git rev-parse HEAD 2>/dev/null); then
  echo "$version" | sudo tee "$APP.new/VERSION" >/dev/null
  echo "$SRC" | sudo tee "$APP.new/SOURCE" >/dev/null
fi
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
  sudo ufw allow 8401:8408/tcp >/dev/null  # websites Claude builds, shown inside MyAI
fi

if [[ $ALLOW_SLEEP -eq 0 ]]; then
  sudo systemctl mask -q sleep.target suspend.target hibernate.target hybrid-sleep.target
fi

if [[ $AUTO_LOGIN -eq 1 ]]; then
  if [[ -d /etc/lightdm ]]; then
    sudo mkdir -p /etc/lightdm/lightdm.conf.d
    printf '[Seat:*]\nautologin-user=%s\nautologin-user-timeout=0\n' "$USER" | sudo tee /etc/lightdm/lightdm.conf.d/60-myai.conf >/dev/null
    echo "The desktop will open by itself after a restart. Anyone at the PC can use it then."
  else
    echo "Automatic sign-in needs Xubuntu's sign-in screen (lightdm), which isn't here. Skipped."
  fi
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

sed "s/@USER@/$USER/" hardware/myai-hw.service | sudo tee /etc/systemd/system/myai-hw.service >/dev/null

# Takes the name back if a network hiccup changes it to something like myai-2.local.
sudo tee /etc/systemd/system/myai-name.service >/dev/null <<EOF
[Unit]
Description=Keep the network name $NAME
After=avahi-daemon.service

[Service]
Type=oneshot
ExecStart=/bin/bash $APP/bin/keep-name.sh ${NAME%.local}
EOF
sudo tee /etc/systemd/system/myai-name.timer >/dev/null <<EOF
[Unit]
Description=Keep the network name $NAME

[Timer]
OnActiveSec=2min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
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
sudo systemctl enable -q myai myai-hw myai-name.timer
sudo systemctl restart myai-name.timer
sudo systemctl restart myai
sudo systemctl restart myai-hw || echo "Fan and light control did not start. See: journalctl -u myai-hw"
for _ in $(seq 20); do
  if curl -fsS --cacert "$DATA/certs/ca.crt" https://localhost/ -o /dev/null 2>/dev/null; then ok=1; break; fi
  sleep 1
done
[[ "${ok:-}" == 1 ]] || die "MyAI did not start. See: journalctl -u myai -n 50"

if has_password agent; then
  me myai link
  me claude mcp get myai >/dev/null 2>&1 || me claude mcp add --scope user myai -- /usr/local/bin/myai mcp >/dev/null || echo "Could not add MyAI to Claude Code. Later, run: claude mcp add --scope user myai -- myai mcp"
fi

step "Done. Open https://$NAME on any device on your network."
echo "The browser warns about the certificate the first time. That is expected; the README explains it."
[[ $ALLOW_SLEEP -eq 1 ]] || echo "Sleep is turned off so you can always reach this PC."
has_password user || echo "Next, set your password: myai set-password user"
[[ -f "$HOME/.claude/.credentials.json" ]] || echo "Next, sign in to Claude: run 'claude' here and follow the steps."
