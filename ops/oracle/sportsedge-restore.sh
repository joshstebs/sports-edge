#!/usr/bin/env bash
# Restore the SportsEdge quota database from a nightly dump (architecture B).
#
#   sudo -u sportsedge ops/oracle/sportsedge-restore.sh \
#     /srv/sportsedge/shared/backups/quota-20261129T031500Z.db.gz --confirm
#
# `--confirm` is required because this replaces live data: the current database
# is moved aside (not deleted) first, so a wrong restore is itself reversible.
#
# Run the drill once before the first real incident and record the date in
# docs/platform/oracle-express-fallback.md §5.

set -euo pipefail

SHARED_DIR="${SPORTSEDGE_SHARED_DIR:-/srv/sportsedge/shared}"
DB="${SPORTSEDGE_QUOTA_DB:-$SHARED_DIR/data/quota.db}"
UNIT="${SPORTSEDGE_UNIT:-sportsedge}"

DUMP="${1:-}"
CONFIRM="${2:-}"

if [[ -z "$DUMP" || ! -f "$DUMP" ]]; then
  echo "usage: $0 <backup.db.gz> --confirm" >&2
  exit 2
fi
if [[ "$CONFIRM" != "--confirm" ]]; then
  echo "refusing to replace $DB without --confirm" >&2
  exit 2
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [[ -f "$DUMP.sha256" ]]; then
  ( cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256" )
fi

gunzip -c "$DUMP" > "$WORK/quota.db"
INTEGRITY="$(sqlite3 "$WORK/quota.db" 'PRAGMA integrity_check;')"
if [[ "$INTEGRITY" != "ok" ]]; then
  echo "restore: dump failed integrity_check ($INTEGRITY); nothing changed" >&2
  exit 1
fi

sudo systemctl stop "$UNIT"

# Keep the outgoing database so the restore can be undone.
if [[ -f "$DB" ]]; then
  mv "$DB" "$DB.before-restore-$(date -u +%Y%m%dT%H%M%SZ)"
fi
install -m 600 "$WORK/quota.db" "$DB"
# WAL/SHM belong to the old database; leaving them would corrupt the new one.
rm -f "$DB-wal" "$DB-shm"

sudo systemctl start "$UNIT"
sleep 2
sudo systemctl --no-pager --lines=5 status "$UNIT" || true

echo "restore: $DUMP applied to $DB; previous database kept beside it"
echo "restore: verify with  curl -s localhost:\${PORT:-8080}/api/data-engine  (storeReadable must be true)"
