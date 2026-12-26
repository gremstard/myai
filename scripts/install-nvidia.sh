#!/usr/bin/env bash
# NVIDIA driver for RTX 50-series cards on Debian 13, from NVIDIA's own repository.
# Debian's packaged driver is too old for these cards.
# Steps from https://wiki.debian.org/NvidiaGraphicsDrivers
set -euo pipefail
. /etc/os-release
[[ "$ID" == debian && "$VERSION_ID" == 13 && "$(dpkg --print-architecture)" == amd64 ]] || { echo "This is for 64-bit Debian 13 only." >&2; exit 1; }
sudo apt-get update -q
sudo apt-get install -y -q linux-headers-amd64 mokutil wget
if mokutil --sb-state 2>/dev/null | grep -q enabled; then
  echo "Secure Boot is on, and would block this driver. Turn it off in the BIOS, then run this again." >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
wget -q -O "$tmp/keyring.deb" https://developer.download.nvidia.com/compute/cuda/repos/debian13/x86_64/cuda-keyring_1.1-1_all.deb
sudo dpkg -i "$tmp/keyring.deb"
sudo apt-get update -q
sudo apt-get install -y nvidia-open
echo "Done. Restart the PC, then run: nvidia-smi"
