#!/usr/bin/env bash
# Daily backup of the database and uploaded files. Installed as /usr/local/bin/sanad-backup.
# Restore the database:  sudo -u postgres pg_restore --clean --if-exists -d sanad <file.dump>
set -euo pipefail

DIR=/var/backups/sanad
KEEP_DAYS=14
STAMP="$(date +%Y%m%d-%H%M%S)"

mkdir -p "$DIR"
sudo -u postgres pg_dump -Fc sanad > "$DIR/db-$STAMP.dump"
tar -czf "$DIR/uploads-$STAMP.tar.gz" -C /var/lib/sanad uploads
chmod 640 "$DIR"/*-"$STAMP".*

find "$DIR" -type f -mtime +$KEEP_DAYS -delete
echo "$(date -Is) backup ok: $STAMP"
