#!/usr/bin/env bash
# Nightly consistent backup of the SportsEdge quota database (architecture B).
#
# Install as a systemd timer or cron entry for the `sportsedge` user:
#   15 3 * * *  /srv/sportsedge/current/ops/oracle/sportsedge-backup.sh >> /srv/sportsedge/shared/backups/backup.log 2>&1
#
# `sqlite3 .backup` is used on purpose: copying a WAL-mode database with cp can
# capture a torn state. The copy is integrity-checked before it is kept, so a
# broken dump is loud instead of silent.
#
# Offsite copy is optional: set RCLONE_REMOTE (e.g. r2:sportsedge-backups) and it
# is pushed with `rclone copy`. No new paid service is implied.

set -euo pipefail

SHARED_DIR="${SPORTSEDGE_SHARED_DIR:-/srv/sportsedge/shared}"
DB="${SPORTSEDGE_QUOTA_DB:-$SHARED_DIR/data/quota.db}"
BACKUP_DIR="$SHARED_DIR/backups"
KEEP="${SPORTSEDGE_BACKUP_KEEP:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

if [[ ! -f "$DB" ]]; then
  echo "backup: $DB does not exist; nothing to back up" >&2
  exit 1
fi
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "backup: sqlite3 is required" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
TMP="$(mktemp "$BACKUP_DIR/.quota-$STAMP.XXXXXX.db")"
trap 'rm -f "$TMP"' EXIT

# Consistent snapshot while the app keeps running.
sqlite3 "$DB" ".backup '$TMP'"

INTEGRITY="$(sqlite3 "$TMP" 'PRAGMA integrity_check;')"
if [[ "$INTEGRITY" != "ok" ]]; then
  echo "backup: integrity_check failed ($INTEGRITY); refusing to keep this dump" >&2
  exit 1
fi

gzip -9 -c "$TMP" > "$BACKUP_DIR/quota-$STAMP.db.gz"
sha256sum "$BACKUP_DIR/quota-$STAMP.db.gz" > "$BACKUP_DIR/quota-$STAMP.db.gz.sha256"

# Retention: newest KEEP dumps.
mapfile -t DUMPS < <(ls -1t "$BACKUP_DIR"/quota-*.db.gz 2>/dev/null || true)
if (( ${#DUMPS[@]} > KEEP )); then
  printf '%s\n' "${DUMPS[@]:KEEP}" | xargs -r rm -f
  printf '%s\n' "${DUMPS[@]:KEEP}" | sed 's/$/.sha256/' | xargs -r rm -f
fi

if [[ -n "${RCLONE_REMOTE:-}" ]] && command -v rclone >/dev/null 2>&1; then
  rclone copy "$BACKUP_DIR/quota-$STAMP.db.gz" "$RCLONE_REMOTE" --quiet
  rclone copy "$BACKUP_DIR/quota-$STAMP.db.gz.sha256" "$RCLONE_REMOTE" --quiet
fi

echo "backup: ok $BACKUP_DIR/quota-$STAMP.db.gz ($(du -h "$BACKUP_DIR/quota-$STAMP.db.gz" | cut -f1))"
