#!/usr/bin/env bash
set -uo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

REPO_DIR="/Users/trongnhan/Downloads/BinMusic"
cd "$REPO_DIR" || exit 1

git fetch origin main --quiet 2>/dev/null || exit 0

LOCAL="$(git rev-parse HEAD 2>/dev/null || true)"
REMOTE="$(git rev-parse origin/main 2>/dev/null || true)"

if [[ -z "$LOCAL" || -z "$REMOTE" || "$LOCAL" == "$REMOTE" ]]; then
  exit 0
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Phát hiện commit mới trên origin/main ($LOCAL -> $REMOTE)"
CHANGED_FILES="$(git diff --name-only "$LOCAL" "$REMOTE")"

git pull --ff-only origin main || exit 1

if echo "$CHANGED_FILES" | grep -q "backend/requirements.txt"; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Cập nhật backend/requirements.txt..."
  ./backend/.venv/bin/pip install -r backend/requirements.txt --quiet
fi

if echo "$CHANGED_FILES" | grep -q "^frontend/"; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Phát hiện thay đổi frontend/, đang build lại PWA..."
  cd "${REPO_DIR}/frontend" && npm install --silent && npm run build && cd "$REPO_DIR"
fi

launchctl kickstart -k "gui/$(id -u)/com.binmusic.pwa"
echo "[$(date '+%Y-%m-%d %H:%M:%S')] ✅ Auto-deploy hoàn tất & đã khởi động lại com.binmusic.pwa!"
