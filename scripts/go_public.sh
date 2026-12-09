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
MODE="${1:-}"
if [[ "${MODE}" == "--mode" && -n "${2:-}" ]]; then
  MODE="${2}"
fi

# Build frontend/dist & venv if missing
if [[ ! -d "backend/.venv" ]]; then
  echo "⚙️  Đang tạo backend/.venv..."
  python3 -m venv backend/.venv
  backend/.venv/bin/pip install --upgrade -r backend/requirements.txt
fi

if [[ ! -f "frontend/dist/index.html" ]]; then
  echo "⚙️  Đang build frontend PWA..."
  (cd frontend && npm install && npm run build)
fi

ensure_server_running() {
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    echo "✅ Server BinMusic đã sẵn sàng tại cổng ${PORT}."
    return 0
  fi

  mkdir -p "${ROOT_DIR}/logs"
  echo "🚀 Đang khởi động server BinMusic ở nền (cổng ${PORT})..."
  nohup "${ROOT_DIR}/backend/.venv/bin/uvicorn" backend.main:app \
    --host 0.0.0.0 \
    --port "${PORT}" \
    --proxy-headers \
    --forwarded-allow-ips="*" \
    >"${ROOT_DIR}/logs/server.log" 2>"${ROOT_DIR}/logs/error.log" &

  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      echo "✅ Server đã lên (HTTP 200 /api/health)."
      return 0
    fi
    sleep 0.5
  done

  echo "❌ Không thể khởi động server trên cổng ${PORT}. Xem logs/error.log."
  exit 1
}

find_tailscale_bin() {
  if command -v tailscale >/dev/null 2>&1; then
    command -v tailscale
    return 0
  fi
  if [[ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]]; then
    echo "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    return 0
  fi
  return 1
}

print_public_banner() {
  local public_url="$1"
  echo ""
  echo "=========================================================="
  echo " 🌍 LINK HTTPS CÔNG KHAI CHO BẠN BÈ & IPHONE:"
  echo " 👉 ${public_url}"
  echo "=========================================================="
  echo " Quét mã QR bằng Camera iPhone → Mở bằng Safari → Thêm vào Màn hình chính:"
  "${ROOT_DIR}/backend/.venv/bin/python" "${ROOT_DIR}/scripts/print_qr.py" "${public_url}" || true
  echo "=========================================================="
}

if [[ -z "${MODE}" ]]; then
  echo "Chọn chế độ public HTTPS cho BinMusic:"
  echo "  1) Tailscale Funnel (Khuyên dùng — link HTTPS cố định vĩnh viễn, miễn phí)"
  echo "  2) Cloudflare Quick Tunnel (Chạy ngay trong 10 giây, không cần đăng nhập)"
  echo "  3) Cloudflare Named Tunnel (Tên miền riêng cố định qua CLOUDFLARE_TUNNEL_TOKEN)"
  read -r -p "Nhập lựa chọn [1/2/3] (mặc định 1): " MODE
  MODE="${MODE:-1}"
fi

ensure_server_running

case "${MODE}" in
  1)
    TS_BIN="$(find_tailscale_bin || true)"
    if [[ -z "${TS_BIN}" ]]; then
      echo "❌ Chưa tìm thấy Tailscale CLI. Tải Tailscale cho macOS tại https://tailscale.com/download/mac"
      exit 1
    fi

    echo "🔗 Đang bật Tailscale Funnel cho cổng ${PORT}..."
    if ! FUNNEL_OUT="$("${TS_BIN}" funnel --bg "${PORT}" 2>&1)"; then
      echo "${FUNNEL_OUT}"
      echo ""
      echo "⚠️  Nếu chưa bật Funnel trong Tailscale Admin Console, hãy làm 2 bước sau:"
      echo "   1. Mở https://login.tailscale.com/admin/acls và bật HTTPS Certificates + Funnel cho tài khoản."
      echo "   2. Chạy lại lệnh: ./scripts/go_public.sh 1"
      exit 1
    fi

    STATUS_OUT="$("${TS_BIN}" funnel status 2>&1 || true)"
    PUBLIC_URL="$(echo "${FUNNEL_OUT}"$'\n'"${STATUS_OUT}" | grep -Eo 'https://[A-Za-z0-9._-]+\.ts\.net' | head -n 1 || true)"

    if [[ -z "${PUBLIC_URL}" ]]; then
      DNS_NAME="$("${TS_BIN}" status --json 2>/dev/null | "${ROOT_DIR}/backend/.venv/bin/python" -c 'import sys,json; d=json.load(sys.stdin); print(d.get("Self",{}).get("DNSName","").rstrip("."))' 2>/dev/null || true)"
      if [[ -n "${DNS_NAME}" ]]; then
        PUBLIC_URL="https://${DNS_NAME}"
      fi
    fi

    if [[ -n "${PUBLIC_URL}" ]]; then
      print_public_banner "${PUBLIC_URL}"
    else
      echo "${FUNNEL_OUT}"
      echo "${STATUS_OUT}"
    fi
    ;;

  2)
    if ! command -v cloudflared >/dev/null 2>&1; then
      if command -v brew >/dev/null 2>&1; then
        echo "⚙️  Chưa có cloudflared — đang cài bằng Homebrew..."
        brew install cloudflared
      else
        echo "❌ Chưa có cloudflared. Cài tại: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
        exit 1
      fi
    fi

    echo "☁️  Đang mở Cloudflare Quick Tunnel (Ctrl+C để dừng)..."
    LOG_FILE="$(mktemp)"
    cloudflared tunnel --url "http://127.0.0.1:${PORT}" 2>&1 | tee "${LOG_FILE}" &
    CF_PID=$!
    trap 'kill ${CF_PID} 2>/dev/null || true; rm -f "${LOG_FILE}"' EXIT

    PUBLIC_URL=""
    for _ in $(seq 1 40); do
      PUBLIC_URL="$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "${LOG_FILE}" | head -n 1 || true)"
      if [[ -n "${PUBLIC_URL}" ]]; then
        break
      fi
      sleep 0.5
    done

    if [[ -n "${PUBLIC_URL}" ]]; then
      print_public_banner "${PUBLIC_URL}"
    fi

    wait "${CF_PID}"
    ;;

  3)
    if ! command -v cloudflared >/dev/null 2>&1; then
      echo "❌ Chưa cài cloudflared."
      exit 1
    fi
    if [[ -z "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
      echo "❌ Thiếu CLOUDFLARE_TUNNEL_TOKEN trong file .env"
      exit 1
    fi
    echo "☁️  Đang chạy Cloudflare Named Tunnel..."
    exec cloudflared tunnel run --token "${CLOUDFLARE_TUNNEL_TOKEN}"
    ;;

  *)
    echo "❌ Chế độ không hợp lệ: ${MODE} (chọn 1, 2 hoặc 3)."
    exit 1
    ;;
esac
