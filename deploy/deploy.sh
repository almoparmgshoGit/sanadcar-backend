#!/usr/bin/env bash
# Pulls the latest code from GitHub and installs it as a new release. Run as root:
#
#   sanad-deploy            (installed by setup-server.sh; same as: bash deploy/deploy.sh)
#
# Builds the new release beside the running one, backs up the database, applies
# migrations, switches the `current` symlink and reloads PM2. If any step before
# the switch fails, the running version is untouched.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then echo "Run as root (sudo)." >&2; exit 1; fi

REPO="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
APP_USER=sanad
APP_HOME=/opt/sanad
SHARED=$APP_HOME/shared
REL="$APP_HOME/releases/$(date +%Y%m%d-%H%M%S)"
KEEP=5

as_app() { sudo -u "$APP_USER" -H bash -c "$1"; }

[[ -f "$SHARED/backend.env" ]] || { echo "Run deploy/setup-server.sh first." >&2; exit 1; }

echo "==> Pulling latest code ($REPO)"
git -C "$REPO" pull --ff-only
echo "    $(git -C "$REPO" log -1 --format='%h %s')"

echo "==> Unpacking into $REL"
mkdir -p "$REL"
# Only committed files: no .env, node_modules or uploads can slip in.
git -C "$REPO" archive HEAD | tar -x -C "$REL"
ln -sf "$SHARED/backend.env" "$REL/.env"
chown -R "$APP_USER:$APP_USER" "$REL"

echo "==> Install, build"
as_app "cd '$REL' && npm ci --no-audit --no-fund && npm run build"

echo "==> Database backup before migrating"
/usr/local/bin/sanad-backup || echo "!! backup failed (continuing; check /var/log/sanad-backup.log)"

echo "==> Migrations"
as_app "cd '$REL' && npx prisma migrate deploy"

echo "==> Switching to the new release"
ln -sfn "$REL" "$APP_HOME/current"
as_app "pm2 startOrReload '$APP_HOME/current/deploy/ecosystem.config.cjs' --update-env && pm2 save"

echo "==> Health check"
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:4000/api/v1/health >/dev/null; then
    echo "OK: API is up."
    break
  fi
  [[ $i -eq 30 ]] && { echo "!! Health check failed. See: sudo -iu sanad pm2 logs --lines 100" >&2; exit 1; }
  sleep 2
done

echo "==> Removing old releases (keeping $KEEP)"
ls -1dt "$APP_HOME"/releases/*/ | tail -n +$((KEEP + 1)) | xargs -r rm -rf
echo "Deployed $(basename "$REL")."
