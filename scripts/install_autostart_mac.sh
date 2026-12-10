#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f ".env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

PORT="${PORT:-8000}"
UVICORN_BIN="${ROOT_DIR}/backend/.venv/bin/uvicorn"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/com.binmusic.pwa.plist"
LOG_DIR="${ROOT_DIR}/logs"

if [[ ! -x "${UVICORN_BIN}" ]]; then
  echo "⚙️  Chưa có backend/.venv — đang tạo và cài dependencies..."
  PYTHON_BIN="$(command -v python3.13 || command -v python3.12 || command -v python3.11 || command -v python3.10 || command -v python3)"
  "${PYTHON_BIN}" -m venv "${ROOT_DIR}/backend/.venv"
  "${ROOT_DIR}/backend/.venv/bin/pip" install --upgrade -r "${ROOT_DIR}/backend/requirements.txt"
fi

if [[ ! -f "${ROOT_DIR}/frontend/dist/index.html" ]]; then
  echo "⚙️  Chưa có frontend/dist — đang build PWA..."
  (cd "${ROOT_DIR}/frontend" && npm install && npm run build)
fi

mkdir -p "${PLIST_DIR}" "${LOG_DIR}"

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.binmusic.pwa</string>

  <key>WorkingDirectory</key>
  <string>${ROOT_DIR}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${UVICORN_BIN}</string>
    <string>backend.main:app</string>
    <string>--host</string>
    <string>0.0.0.0</string>
    <string>--port</string>
    <string>${PORT}</string>
    <string>--loop</string>
    <string>uvloop</string>
    <string>--http</string>
    <string>httptools</string>
    <string>--proxy-headers</string>
    <string>--forwarded-allow-ips=*</string>
  </array>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>PYTHONUNBUFFERED</key>
    <string>1</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <true/>

  <key>StandardOutPath</key>
  <string>${LOG_DIR}/server.log</string>

  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/error.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "${PLIST_PATH}"
launchctl kickstart -k "gui/$(id -u)/com.binmusic.pwa"

sleep 2
if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "✅ Đã cài và bật chạy ngầm 24/7 thành công (LaunchAgent: com.binmusic.pwa)!"
  echo "   Log: ${LOG_DIR}/server.log"
else
  echo "⚠️  Đã cài LaunchAgent, hãy kiểm tra log tại ${LOG_DIR}/error.log"
fi
