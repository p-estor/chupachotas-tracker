#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="${REPO_DIR:-/root/rift-tracker}"
cd "$REPO_DIR"

if [ -n "$(git status --porcelain)" ]; then
  echo "[deploy] ERROR: Working tree in $REPO_DIR has uncommitted or colliding untracked changes. Clean/backup before deploying." >&2
  git status -s >&2
  exit 1
fi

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
