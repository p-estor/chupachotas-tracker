#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="${REPO_DIR:-/root/rift-tracker}"
cd "$REPO_DIR"

OLD_HEAD=$(git rev-parse HEAD)
git pull --ff-only
NEW_HEAD=$(git rev-parse HEAD)

if git diff --name-only "$OLD_HEAD" "$NEW_HEAD" | grep -qx 'backend/package-lock.json'; then
  echo "[deploy] backend/package-lock.json changed — running npm ci --omit=dev"
  (cd backend && npm ci --omit=dev)
else
  echo "[deploy] backend/package-lock.json unchanged — skipping npm ci"
fi

node -c backend/server.js
pm2 restart rift-tracker-backend --update-env
echo "[deploy] Done: $OLD_HEAD -> $NEW_HEAD"
