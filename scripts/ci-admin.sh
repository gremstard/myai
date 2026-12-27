#!/usr/bin/env bash
# Used by the automated check: root only with the PC's password, and the Update button.
set -euo pipefail
site=(curl -fsS --cacert "$HOME/.local/share/myai/certs/ca.crt" -b "$HOME/jar" -H 'Content-Type: application/json')
if sudo -n true 2>/dev/null; then echo "sudo should need a password here"; exit 1; fi

cat > "$HOME/admin.mjs" <<'EOF'
import assert from 'node:assert/strict';
const { Admin } = await import('/opt/myai/server/admin.js');
const admin = new Admin(), password = 'pc pass $1';
await assert.rejects(admin.check('wrong'), /password/);
await admin.check(password);
const { code, out } = await admin.run(password, 'id -u; cat; echo done', '/tmp');
assert.deepEqual([code, out], [0, '0\ndone\n']);
await assert.rejects(admin.check('wrong'), /password/, 'sudo must not remember');
process.exit(0);
EOF
node "$HOME/admin.mjs"

# A newer version to find: a copy of this repo with one more commit.
cd "$HOME/myai"
git checkout -q -B main
git clone -q --bare . "$HOME/origin.git"
git remote set-url origin "$HOME/origin.git"
git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git fetch -q && git branch -q -u origin/main
git clone -q "$HOME/origin.git" "$HOME/next"
cd "$HOME/next"
echo '/* newer */' >> public/style.css
git -c user.name=ci -c user.email=ci@example.com commit -qam 'A newer version' && git push -q
"${site[@]}" https://myai.local/api/update | grep 'A newer version'
[[ "$(curl -s --cacert "$HOME/.local/share/myai/certs/ca.crt" -b "$HOME/jar" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' https://myai.local/api/update -d '{"password":"wrong"}')" == 400 ]]
"${site[@]}" https://myai.local/api/update -d '{"password":"pc pass $1"}'
for _ in $(seq 100); do
  sleep 3
  now=$("${site[@]}" https://myai.local/api/update/progress || true)
  grep -qE '"state":"(done|failed)"' <<< "$now" && break
done
echo "$now"
grep -q '"state":"done"' <<< "$now"
curl -fsS --cacert "$HOME/.local/share/myai/certs/ca.crt" https://myai.local/style.css | grep 'newer'
"${site[@]}" https://myai.local/api/update | grep '"changes":\[\]'
# Nothing of the user's may now belong to root.
[[ -z "$(find "$HOME" -user root -print -quit)" ]]
[[ "$(systemctl show -p User --value myai)" == me ]]
