#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PIP_BIN="${ROOT_DIR}/backend/.venv/bin/pip"
PLIST_PATH="${HOME}/Library/LaunchAgents/com.binmusic.pwa.plist"

echo "⬆️  Đang cập nhật yt-dlp lên bản mới nhất..."
"${PIP_BIN}" install --upgrade yt-dlp

if [[ -f "${PLIST_PATH}" ]]; then
  echo "🔄 Đang khởi động lại dịch vụ BinMusic (LaunchAgent)..."
  launchctl kickstart -k "gui/$(id -u)/com.binmusic.pwa"
  echo "✅ Hoàn tất! Phiên bản yt-dlp hiện tại:"
  "${ROOT_DIR}/backend/.venv/bin/yt-dlp" --version
else
  echo "✅ Đã cập nhật yt-dlp xong. Khởi động lại server bằng ./scripts/start_local.sh nếu đang chạy thủ công."
fi
