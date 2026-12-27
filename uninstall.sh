#!/usr/bin/env bash
# Removes MyAI. Keeps your chats, passwords and files.
set -euo pipefail
sudo systemctl disable --now myai myai-hw myai-name.timer 2>/dev/null || true
sudo rm -rf /opt/myai /usr/local/bin/myai /etc/systemd/system/myai.service /etc/systemd/system/myai-hw.service /etc/systemd/system/myai-name.service /etc/systemd/system/myai-name.timer /var/lib/myai-hw /var/lib/myai-update /etc/sysctl.d/60-myai.conf /etc/lightdm/lightdm.conf.d/60-myai.conf
sudo systemctl daemon-reload
sudo systemctl unmask -q sleep.target suspend.target hibernate.target hybrid-sleep.target
sudo sed -i -E 's/^host-name=myai$/#host-name=foo/' /etc/avahi/avahi-daemon.conf
sudo systemctl restart avahi-daemon || true
command -v claude >/dev/null && claude mcp remove --scope user myai >/dev/null 2>&1 || true
echo "Removed. Your chats and passwords are still in ~/.local/share/myai, and your files in ~/myai-workspace."
