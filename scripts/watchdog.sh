#!/usr/bin/env bash
set -uo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

LOCKFILE="/tmp/binmusic_deploy.lock"
HEALTH_URL="http://127.0.0.1:8000/api/health"
PWA_LABEL="gui/$(id -u)/com.binmusic.pwa"

# Do not interfere while an active deploy is restarting/rebuilding
if [[ -f "$LOCKFILE" ]]; then
  LOCK_PID="$(cat "$LOCKFILE" 2>/dev/null || true)"
  if [[ -n "$LOCK_PID" ]] && kill -0 "$LOCK_PID" 2>/dev/null; then
    exit 0
  fi
fi

if curl -sf --max-time 5 "$HEALTH_URL" >/dev/null 2>&1; then
  exit 0
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S')] ⚠️ Watchdog phát hiện /api/health không phản hồi (<5s) — đang khởi động lại com.binmusic.pwa..."
launchctl kickstart -k "$PWA_LABEL"
sleep 3

if curl -sf --max-time 5 "$HEALTH_URL" >/dev/null 2>&1; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ✅ Watchdog đã hồi phục com.binmusic.pwa thành công (200 OK)."
else
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ❌ Watchdog đã kickstart com.binmusic.pwa nhưng /api/health vẫn chưa trả về 200."
fi
