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

if [[ ! -d "backend/.venv" ]]; then
  echo "⚙️  Đang tạo backend/.venv và cài dependencies..."
  python3 -m venv backend/.venv
  backend/.venv/bin/pip install --upgrade -r backend/requirements.txt
fi

if [[ ! -f "frontend/dist/index.html" ]]; then
  echo "⚙️  Chưa thấy frontend/dist — đang build PWA..."
  (cd frontend && npm install && npm run build)
fi

LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"

echo "=================================================="
echo " 🎧 BinMusic Self-Host Server"
echo " Local : http://127.0.0.1:${PORT}"
echo " Wi-Fi : http://${LAN_IP}:${PORT}  (mở trên Safari iPhone)"
echo "=================================================="

exec "${ROOT_DIR}/backend/.venv/bin/uvicorn" backend.main:app \
  --host 0.0.0.0 \
  --port "${PORT}" \
  --proxy-headers \
  --forwarded-allow-ips="*"
