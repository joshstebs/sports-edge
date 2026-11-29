#!/usr/bin/env bash
# Read-only capacity check for the Oracle Express fallback (architecture B).
#
#   ops/oracle/capacity-check.sh
#
# It changes nothing: no install, no restart, no service edit. Paste the output
# back so the decision in docs/platform/oracle-express-fallback.md §1 is made on
# numbers rather than assumptions.
#
# Exit codes: 0 = headroom confirmed, 1 = does not fit (do not proceed), 2 = usage error.

set -uo pipefail

MIN_FREE_MB=2048
MIN_FREE_GB=20
MAX_LOAD_PER_CPU=0.7

echo "== host =="
hostname
uname -srm
uptime

echo
echo "== cpu =="
CPUS="$(nproc)"
echo "logical cpus: $CPUS"
awk -v cpus="$CPUS" '{printf "load average: %s %s %s (per cpu: %.2f)\n", $1, $2, $3, $1/cpus}' /proc/loadavg

echo
echo "== memory (MB) =="
free -m
MEM_AVAILABLE_MB="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)"
echo "MemAvailable: ${MEM_AVAILABLE_MB} MB (required: >= ${MIN_FREE_MB} MB)"

echo
echo "== disk =="
df -h / /srv 2>/dev/null || df -h /
DATA_MOUNT="$(df -P /srv 2>/dev/null | awk 'NR==2 {print $6}')"
DATA_FREE_GB="$(df -P /srv 2>/dev/null | awk 'NR==2 {print $4/1024/1024}')"
if [[ -z "${DATA_MOUNT:-}" ]]; then
  echo "WARNING: /srv does not exist or is not a separate mount — confirm the persistent block volume before deploying"
  DATA_FREE_GB="$(df -P / | awk 'NR==2 {print $4/1024/1024}')"
  DATA_MOUNT="/"
fi
printf 'data volume: %s, free %.1f GB (required: >= %s GB)\n' "$DATA_MOUNT" "$DATA_FREE_GB" "$MIN_FREE_GB"

echo
echo "== running services =="
systemctl list-units --type=service --state=running --no-pager --no-legend | awk '{print $1}' | sort

echo
echo "== listening ports (first 20) =="
(ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null || echo "ss/netstat unavailable") | head -20

echo
echo "== node =="
if command -v node >/dev/null 2>&1; then
  node --version
else
  echo "node: not installed (server/package.json engines decide the required major)"
fi

echo
echo "== verdict =="
FAIL=0
if (( MEM_AVAILABLE_MB < MIN_FREE_MB )); then
  echo "FAIL memory: ${MEM_AVAILABLE_MB} MB available, need ${MIN_FREE_MB} MB"
  FAIL=1
fi
if awk -v free="$DATA_FREE_GB" -v need="$MIN_FREE_GB" 'BEGIN { exit !(free < need) }'; then
  echo "FAIL disk: ${DATA_FREE_GB%.*} GB free on $DATA_MOUNT, need ${MIN_FREE_GB} GB"
  FAIL=1
fi
if awk -v load="$(cut -d' ' -f1 /proc/loadavg)" -v cpus="$CPUS" -v max="$MAX_LOAD_PER_CPU" 'BEGIN { exit !(load/cpus > max) }'; then
  echo "FAIL load: already above ${MAX_LOAD_PER_CPU} per cpu; adding an app is not free here"
  FAIL=1
fi

if (( FAIL == 0 )); then
  echo "OK: headroom exists for the documented limits (1G RAM, 1.5 CPU, 256 tasks, ~20 GB disk)."
  echo "Confirm with OracleStebs that ApexVoice's and the sports apps' headroom is unchanged before proceeding."
  exit 0
fi

echo "DO NOT PROCEED without a resize decision (a resize is a paid change and needs approval)."
exit 1
