#!/usr/bin/env bash
# Used by the automated check: does an installed copy really work?
set -euo pipefail
pw="ci-$RANDOM$RANDOM$RANDOM"
printf '%s' "$pw" | myai set-password user
printf '%s' "claude-$pw" | myai set-password claude
ca="$HOME/.local/share/myai/certs/ca.crt"
site=(curl -fsS --cacert "$ca" -b "$HOME/jar" -c "$HOME/jar" -H 'Content-Type: application/json')

getent hosts myai.local
[[ "$(systemctl show -p User --value myai)" == "$(id -un)" ]]
curl -fsS http://localhost/ca.crt | cmp - "$ca"
[[ "$(curl -s -o /dev/null -w '%{redirect_url}' http://localhost/)" == https://myai.local/ ]]
"${site[@]}" https://myai.local/api/login -d "{\"password\":\"$pw\"}"
"${site[@]}" https://myai.local/api/system

# The terminal, on Linux.
id=$("${site[@]}" https://myai.local/api/terminals -d '{}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).id')
"${site[@]}" "https://myai.local/api/terminals/$id/input" -d '{"data":"echo $((6*7))x; sudo -n id -u\r"}'
sleep 3
"${site[@]}" "https://myai.local/api/terminals/$id" | grep 42x

# Claude isn't signed in here, so a chat must end with a clear error, not hang.
chat=$("${site[@]}" https://myai.local/api/chats -d '{}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).id')
"${site[@]}" "https://myai.local/api/chats/$chat/send" -d '{"text":"hi"}'
for _ in $(seq 30); do
  sleep 1
  out=$("${site[@]}" "https://myai.local/api/chats/$chat")
  grep -q '"running":false' <<< "$out" && break
done
echo "$out"
grep -q '"running":false' <<< "$out"
grep -q '"t":"error"' <<< "$out"

# The Claude side.
myai link
myai send "hello from Debian"
"${site[@]}" https://myai.local/api/chats | grep '"kind":"bridge"'
