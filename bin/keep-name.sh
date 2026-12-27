#!/usr/bin/env bash
# Run every few minutes as root. When the network hiccups, avahi can mistake this PC's own
# echo for another one and rename it, for example to myai-2.local. This takes the name back.
set -euo pipefail
want=${1:-myai}
now=$(busctl --json=short call org.freedesktop.Avahi / org.freedesktop.Avahi.Server GetHostName | grep -oE '"data":\["[^"]*"' | cut -d'"' -f4)
if [[ "$now" =~ ^$want-[0-9]+$ ]]; then
  echo "The network name became $now.local. Changing it back to $want.local."
  avahi-set-host-name "$want"
fi
