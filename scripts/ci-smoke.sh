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

# The fan service answers. This machine has no fans, so it must say it stays automatic.
"${site[@]}" https://myai.local/api/hardware | grep '"fan": *"auto"'
"${site[@]}" https://myai.local/api/hardware -d '{"fan":"off","night":{"on":true,"from":"23:00","to":"08:00"}}' | tee /dev/stderr | grep "can't be read"
sudo grep '"on": true' /var/lib/myai-hw/state.json
"${site[@]}" https://myai.local/api/hardware -d '{"fan":"auto","night":{"on":false,"from":"23:00","to":"08:00"}}' >/dev/null
sudo systemctl kill -s KILL myai-hw; sleep 6; systemctl is-active myai-hw
openrgb --version || echo "OpenRGB is missing"

# The record that explains a sudden power loss, and the network name coming back.
sudo tail -2 /var/lib/myai-hw/history | grep 'fans='
systemctl is-active myai-name.timer
sudo avahi-set-host-name myai-2; sleep 3
sudo systemctl start myai-name.service; sleep 3
getent hosts myai.local
busctl call org.freedesktop.Avahi / org.freedesktop.Avahi.Server GetHostName | grep '"myai"'

# A website from a project: found, shown on its own port, and private.
"${site[@]}" https://myai.local/api/projects -d '{"name":"ci-site"}' >/dev/null
echo 'hello from a site' > "$HOME/myai-workspace/ci-site/index.html"
(cd "$HOME/myai-workspace/ci-site" && exec python3 -m http.server 8941 >/dev/null 2>&1) & dev=$!
sleep 2
"${site[@]}" https://myai.local/api/sites | grep '"port":8941'
gate=$("${site[@]}" https://myai.local/api/sites -d '{"port":8941}' | tee /dev/stderr | grep -oE '"gate":[0-9]+' | cut -d: -f2)
"${site[@]}" "https://myai.local:$gate/" | grep 'hello from a site'
test "$(curl -s --cacert "$ca" -o /dev/null -w '%{http_code}' "https://myai.local:$gate/")" = 401
kill "$dev"
"${site[@]}" "https://myai.local/api/changes?cwd=$HOME/myai-workspace/ci-site" | grep 'index.html'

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
myai send "hello from Ubuntu"
"${site[@]}" https://myai.local/api/chats | grep '"kind":"bridge"'
