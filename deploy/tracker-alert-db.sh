#!/bin/bash
set -euo pipefail
SCRIPT_NAME="tracker-alert-db"
ENV_FILE="/etc/tracker-alerts.env"
STAMP_FILE="/tmp/tracker-alert-db.last"
COOLDOWN_SEC=3600

if [ ! -f "$ENV_FILE" ]; then
  echo "[$SCRIPT_NAME] ERROR: $ENV_FILE not found" >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$ENV_FILE"
if [ -z "${DISCORD_WEBHOOK_URL:-}" ]; then
  echo "[$SCRIPT_NAME] ERROR: DISCORD_WEBHOOK_URL is empty in $ENV_FILE" >&2
  exit 1
fi

NOW=$(date +%s)
LAST=$(cat "$STAMP_FILE" 2>/dev/null || echo 0)
if [ $((NOW - LAST)) -lt "$COOLDOWN_SEC" ]; then
  exit 0
fi

DB_PATH="/root/rift-tracker/backend/database.sqlite"
if [ ! -f "$DB_PATH" ]; then
  echo "[$SCRIPT_NAME] ERROR: $DB_PATH not found" >&2
  exit 1
fi

MAIN_BYTES=$(stat -c %s "$DB_PATH")
WAL_BYTES=0
SHM_BYTES=0
[ -f "${DB_PATH}-wal" ] && WAL_BYTES=$(stat -c %s "${DB_PATH}-wal")
[ -f "${DB_PATH}-shm" ] && SHM_BYTES=$(stat -c %s "${DB_PATH}-shm")

SIZE_BYTES=$((MAIN_BYTES + WAL_BYTES + SHM_BYTES))
LIMIT_BYTES=$((700 * 1024 * 1024))
if [ "$SIZE_BYTES" -gt "$LIMIT_BYTES" ]; then
  TOTAL_MB=$((SIZE_BYTES / 1024 / 1024))
  MAIN_MB=$((MAIN_BYTES / 1024 / 1024))
  WAL_MB=$((WAL_BYTES / 1024 / 1024))
  SHM_KB=$((SHM_BYTES / 1024))
  curl -fsS --max-time 10 -H "Content-Type: application/json" \
    -d "{\"content\":\"[VPS Alerta DB] database.sqlite pesa ${TOTAL_MB} MB (db=${MAIN_MB}MB, wal=${WAL_MB}MB, shm=${SHM_KB}KB; umbral > 700 MB)\"}" \
    "$DISCORD_WEBHOOK_URL" >/dev/null
  echo "$NOW" > "$STAMP_FILE"
fi
