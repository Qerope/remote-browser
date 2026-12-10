#!/usr/bin/env bash
# Ships this checkout to the server's /opt/remote-browser and restarts it; rolls back if it doesn't come up.
# First-time setup (user, service, env, nginx, browsers) stays in install.sh, run on the server.
#   deploy/deploy.sh            # tests, upload, restart, check
set -euo pipefail
HOST=${HOST:-qerope}
cd "$(dirname "$0")/.."
npm test --silent >/dev/null || { echo "Tests failed; nothing deployed." >&2; exit 1; }
FILES=(server.js url.js totp.js userscripts.js watch.js package.json package-lock.json public)
rsync -az --delete --exclude .DS_Store "${FILES[@]}" "$HOST:/tmp/rb-src/"
ssh "$HOST" 'sudo bash -s' <<'REMOTE'
set -euo pipefail
D=/opt/remote-browser; B=/var/backups/remote-browser/$(date +%Y%m%d-%H%M%S)
mkdir -p "$B"; for f in server.js url.js totp.js userscripts.js watch.js package.json package-lock.json public; do [[ -e $D/$f ]] && cp -a $D/$f "$B"/; done
deps=$(cmp -s /tmp/rb-src/package-lock.json $D/package-lock.json || echo yes)
rsync -a --delete /tmp/rb-src/public/ $D/public/
cp /tmp/rb-src/{server.js,url.js,totp.js,userscripts.js,watch.js,package.json,package-lock.json} $D/
[[ -n "$deps" ]] && (cd $D && npm ci --omit=dev --silent)
chown -R root:root $D; chmod -R go+rX $D
systemctl restart remote-browser
for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --unix-socket /run/remote-browser/sock http://rb/ || true)
  [[ "$code" =~ ^(200|302|303)$ ]] && break; sleep 1
done
if [[ ! "$code" =~ ^(200|302|303)$ ]]; then
  echo "rb didn't come up ($code); rolling back to $B" >&2
  cp -a "$B"/. $D/; [[ -n "$deps" ]] && (cd $D && npm ci --omit=dev --silent); systemctl restart remote-browser; exit 1
fi
ls -1dt /var/backups/remote-browser/* | tail -n +6 | xargs -r rm -rf   # keep the last 5
sudo -u ubuntu git -C /home/ubuntu/remote-browser pull -q --ff-only || echo "(server checkout not updated)"
echo "rb is up ($code)"
REMOTE
