#!/usr/bin/env bash
set -euo pipefail

PLIST_PATH="${HOME}/Library/LaunchAgents/com.binmusic.pwa.plist"

if [[ -f "${PLIST_PATH}" ]]; then
  launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || true
  rm -f "${PLIST_PATH}"
  echo "✅ Đã gỡ dịch vụ chạy ngầm com.binmusic.pwa."
else
  echo "ℹ️  Không tìm thấy ${PLIST_PATH}."
fi
