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

# Cache purge blocked: the backend touches PRUNE_OK_FILE after every successful purge (every 15 min).
# One notice when it goes stale and one when it recovers. Runs before the size cooldown below, which exits early.
PRUNE_OK_FILE="/var/tmp/tracker-prune.ok"
PRUNE_STAMP_FILE="/tmp/tracker-alert-prune.last"
PRUNE_MAX_AGE_SEC=3600  # normal gap is under ~20 min, so this takes about 3 failed purges in a row

notify_prune() {
  if ! curl -fsS --max-time 10 -H "Content-Type: application/json" -d "{\"content\":\"$1\"}" "$DISCORD_WEBHOOK_URL" >/dev/null; then
    echo "[$SCRIPT_NAME] ERROR: could not send the purge notice, retrying on the next run" >&2
    return 1
  fi
}

if [ ! -e "$PRUNE_OK_FILE" ]; then
  touch "$PRUNE_OK_FILE" || true  # just deployed: start counting from now
fi
PRUNE_LAST_OK=$(stat -c %Y "$PRUNE_OK_FILE" 2>/dev/null || echo "$NOW")
PRUNE_AGE_SEC=$((NOW - PRUNE_LAST_OK))
if [ "$PRUNE_AGE_SEC" -gt "$PRUNE_MAX_AGE_SEC" ]; then
  if [ ! -e "$PRUNE_STAMP_FILE" ] && notify_prune "[VPS Alerta DB] limpieza bloqueada: no se pudo obtener la lista de participantes de chupachotas.es (causa probable). Sin limpieza correcta desde hace $((PRUNE_AGE_SEC / 60)) min; busca DB Auto-Prune en el log de rift-tracker-backend."; then
    echo "$NOW" > "$PRUNE_STAMP_FILE" || true
  fi
elif [ -e "$PRUNE_STAMP_FILE" ] && notify_prune "[VPS Alerta DB] limpieza recuperada: la caché del tracker vuelve a limpiarse con normalidad."; then
  rm -f "$PRUNE_STAMP_FILE"
fi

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
