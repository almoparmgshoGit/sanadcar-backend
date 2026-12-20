#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 VPS for Sanad Car, then the first deploy.
# Run as root from a clone of the backend repository:
#
#   bash deploy/setup-server.sh [DOMAIN] [EMAIL]
#
# DOMAIN is where the API is served (e.g. sanadcar.com → https://sanadcar.com/api/v1); its DNS
# A record must point at this server first. No domain yet? Leave it out: the script uses an
# sslip.io name built from the public IP (1-2-3-4.sslip.io), which gets a real certificate.
# The dashboard is hosted separately (Vercel) and is not installed here.
# Safe to re-run: existing secrets, database and env files are kept.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then echo "Run as root (sudo)." >&2; exit 1; fi

APP_USER=sanad
APP_HOME=/opt/sanad
SHARED=$APP_HOME/shared
UPLOADS=/var/lib/sanad/uploads
BACKUPS=/var/backups/sanad
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PUBLIC_IP="$(curl -4 -fsS https://api.ipify.org || hostname -I | awk '{print $1}')"
IP_DASHED="${PUBLIC_IP//./-}"
DOMAIN="${1:-${IP_DASHED}.sslip.io}"
EMAIL="${2:-}"

echo "==> API: https://$DOMAIN/api/v1"

# Random secrets from the kernel CSPRNG, URL-safe.
rand() { openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=\n'; }

echo "==> System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get upgrade -y
apt-get install -y git curl ca-certificates gnupg ufw nginx postgresql postgresql-contrib \
  certbot python3-certbot-nginx fail2ban unattended-upgrades build-essential

echo "==> Node.js 24 LTS + PM2"
if ! command -v node >/dev/null || [[ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
npm install -g pm2@latest

echo "==> Swap (headroom for npm installs and builds on small servers)"
if ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "==> Firewall: only SSH, HTTP, HTTPS (ports 4000/5432 stay private)"
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw --force enable

echo "==> App user and folders"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "$APP_HOME" --shell /bin/bash "$APP_USER"
mkdir -p "$APP_HOME/releases" "$SHARED" "$UPLOADS" "$BACKUPS"
chown -R "$APP_USER:$APP_USER" "$APP_HOME" "$UPLOADS"
chmod 750 "$APP_HOME" "$SHARED" "$UPLOADS"
chown postgres:"$APP_USER" "$BACKUPS"; chmod 750 "$BACKUPS"

echo "==> PostgreSQL (local only)"
systemctl enable --now postgresql
DB_PASS_FILE="$SHARED/.db-password"
if [[ ! -f "$DB_PASS_FILE" ]]; then
  rand 32 > "$DB_PASS_FILE"; chmod 600 "$DB_PASS_FILE"; chown "$APP_USER:$APP_USER" "$DB_PASS_FILE"
fi
DB_PASS="$(cat "$DB_PASS_FILE")"
sudo -u postgres psql -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'sanad') THEN
    CREATE ROLE sanad LOGIN PASSWORD '$DB_PASS';
  ELSE
    ALTER ROLE sanad WITH LOGIN PASSWORD '$DB_PASS';
  END IF;
END \$\$;
SQL
sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='sanad'" | grep -q 1 \
  || sudo -u postgres createdb -O sanad sanad

echo "==> Environment files (secrets generated once, never overwritten)"
BACKEND_ENV="$SHARED/backend.env"
if [[ ! -f "$BACKEND_ENV" ]]; then
  cat > "$BACKEND_ENV" <<ENV
NODE_ENV=production
PORT=4000

DATABASE_URL="postgresql://sanad:${DB_PASS}@127.0.0.1:5432/sanad"

JWT_ACCESS_SECRET=$(rand 64)
JWT_ISSUER=sanad-car-api
JWT_AUDIENCE=sanad-car-app
ACCESS_TOKEN_TTL_SECONDS=900
REFRESH_TOKEN_TTL_DAYS=30

OTP_PEPPER=$(rand 48)
# Encrypts IBANs at rest. Back this up somewhere safe: losing it makes stored IBANs unreadable.
DATA_ENCRYPTION_KEY=$(rand 32)

# The mobile app and the dashboard (which calls the API from its server) don't need CORS.
CORS_ORIGINS=
# Only Nginx on this machine connects to the API; it sets the real client IP.
TRUST_PROXY=loopback

UPLOAD_DIR=${UPLOADS}

# OTP by SMS (Authentica): set the API key from the dashboard (Settings → SMS verification).

# Payment gateway. Until the Telr keys are entered in the dashboard (Settings → Payment gateway) this stays
# mock. Then: PAYMENT_PROVIDER=telr, ALLOW_MOCK_PROVIDERS=false, and set PUBLIC_WEB_URL / PUBLIC_API_URL.
PAYMENT_PROVIDER=mock
ALLOW_MOCK_PROVIDERS=true
# The API's public base URL (no /api/v1): Telr's webhook goes to <PUBLIC_API_URL>/api/v1/payments/telr/advice.
PUBLIC_API_URL=

# Used once by "npm run db:seed" to create the first admin. Delete the password afterwards.
ADMIN_EMAIL=
ADMIN_NAME=
ADMIN_PASSWORD=
ENV
fi
chown "$APP_USER:$APP_USER" "$BACKEND_ENV"
chmod 600 "$BACKEND_ENV"

# Shared with the dashboard (Vercel env SANAD_EDGE_SECRET) so Nginx trusts its client-IP header.
EDGE_SECRET_FILE="$SHARED/edge-secret"
if [[ ! -f "$EDGE_SECRET_FILE" ]]; then rand 36 > "$EDGE_SECRET_FILE"; fi
chmod 600 "$EDGE_SECRET_FILE"
EDGE_SECRET="$(cat "$EDGE_SECRET_FILE")"

echo "==> Nginx"
sed -e "s/__DOMAIN__/$DOMAIN/g" -e "s/__EDGE_SECRET__/$EDGE_SECRET/g" \
  "$SCRIPT_DIR/nginx/sanad.conf.template" > /etc/nginx/sites-available/sanad.conf
# Holds the edge secret: readable by root only (the Nginx master process runs as root).
chmod 600 /etc/nginx/sites-available/sanad.conf
ln -sf /etc/nginx/sites-available/sanad.conf /etc/nginx/sites-enabled/sanad.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

echo "==> HTTPS certificates (Let's Encrypt)"
if [[ -n "$EMAIL" ]]; then CERT_MAIL=(-m "$EMAIL"); else CERT_MAIL=(--register-unsafely-without-email); fi
certbot --nginx --non-interactive --agree-tos --redirect "${CERT_MAIL[@]}" -d "$DOMAIN"

echo "==> PM2 on boot"
pm2 startup systemd -u "$APP_USER" --hp "$APP_HOME" >/dev/null
sudo -u "$APP_USER" -H pm2 install pm2-logrotate >/dev/null 2>&1 || true

echo "==> Daily backup at 03:30 (database + uploads, kept 14 days)"
install -m 755 "$SCRIPT_DIR/backup.sh" /usr/local/bin/sanad-backup
echo "30 3 * * * root /usr/local/bin/sanad-backup >> /var/log/sanad-backup.log 2>&1" > /etc/cron.d/sanad-backup

echo "==> 'sanad-deploy' command (pull from GitHub + deploy)"
ln -sf "$SCRIPT_DIR/deploy.sh" /usr/local/bin/sanad-deploy
chmod 755 "$SCRIPT_DIR/deploy.sh"

echo "==> First deploy"
bash "$SCRIPT_DIR/deploy.sh"

echo
echo "Done."
echo "  API health:  https://$DOMAIN/api/v1/health"
echo
echo "Dashboard (Vercel) environment variables:"
echo "  SANAD_API_URL=https://$DOMAIN/api/v1"
echo "  SANAD_EDGE_SECRET=$EDGE_SECRET"
echo
echo "Next: edit $BACKEND_ENV (ADMIN_*), then set the SMS key in the dashboard. Future updates: sanad-deploy"
