#!/usr/bin/env bash
set -uo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export HOME="/Users/trongnhan"
export CI=true
export npm_config_update_notifier=false
export npm_config_audit=false
export npm_config_fund=false

REPO_DIR="/Users/trongnhan/BinMusic"
LOCKFILE="/tmp/binmusic_deploy.lock"
BUILD_STAGE="/tmp/binmusic_fe_build"
PYTHON_BIN="${REPO_DIR}/backend/.venv/bin/python"
PIP_BIN="${REPO_DIR}/backend/.venv/bin/pip"
HEALTH_URL="http://127.0.0.1:8000/api/health"
PWA_LABEL="gui/$(id -u)/com.binmusic.pwa"

cd "$REPO_DIR" || exit 1

# 1. Prevent concurrent overlapping deploys using PID lockfile
if [[ -f "$LOCKFILE" ]]; then
  LOCK_PID="$(cat "$LOCKFILE" 2>/dev/null || true)"
  if [[ -n "$LOCK_PID" ]] && kill -0 "$LOCK_PID" 2>/dev/null; then
    exit 0
  fi
  rm -f "$LOCKFILE"
fi
echo "$$" > "$LOCKFILE"
trap 'rm -f "$LOCKFILE"; rm -rf "$BUILD_STAGE"' EXIT

run_with_timeout() {
  local seconds="$1"
  shift
  if [[ -x "$PYTHON_BIN" ]]; then
    "$PYTHON_BIN" -c '
import subprocess, sys
timeout_sec = int(sys.argv[1])
cmd = sys.argv[2:]
try:
    rc = subprocess.call(cmd, stdin=subprocess.DEVNULL, timeout=timeout_sec)
    sys.exit(rc)
except subprocess.TimeoutExpired:
    sys.stderr.write(f"[auto_deploy] Command timed out after {timeout_sec}s: {cmd}\n")
    sys.exit(124)
' "$seconds" "$@"
  else
    "$@"
  fi
}

rebuild_frontend() {
  local install_needed="${1:-0}"
  rm -rf "$BUILD_STAGE"
  mkdir -p "$BUILD_STAGE"
  # APFS copy-on-write clone to /tmp avoids macOS ~/Downloads TCC stalls on esbuild/npm
  if ! cp -cR "${REPO_DIR}/frontend" "${BUILD_STAGE}/frontend" 2>/dev/null; then
    cp -R "${REPO_DIR}/frontend" "${BUILD_STAGE}/frontend" || return 1
  fi
  if [[ -f "${REPO_DIR}/version.json" ]]; then
    cp "${REPO_DIR}/version.json" "${BUILD_STAGE}/version.json" 2>/dev/null || true
  fi

  cd "${BUILD_STAGE}/frontend" || return 1
  if [[ "$install_needed" -eq 1 || ! -d "node_modules" ]]; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] Đang chạy npm install..."
    run_with_timeout 180 npm install --no-audit --no-fund --prefer-offline --silent || {
      cd "$REPO_DIR" || true
      return 1
    }
    rm -rf "${REPO_DIR}/frontend/node_modules"
    cp -cR "${BUILD_STAGE}/frontend/node_modules" "${REPO_DIR}/frontend/node_modules" 2>/dev/null \
      || cp -R "${BUILD_STAGE}/frontend/node_modules" "${REPO_DIR}/frontend/node_modules"
  fi

  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Đang build frontend PWA (npm run build)..."
  run_with_timeout 180 npm run build || {
    cd "$REPO_DIR" || true
    return 1
  }

  # Atomic swap of built dist/ into live repo only after build succeeds
  rm -rf "${REPO_DIR}/frontend/dist.new" "${REPO_DIR}/frontend/dist.prev"
  cp -cR "${BUILD_STAGE}/frontend/dist" "${REPO_DIR}/frontend/dist.new" 2>/dev/null \
    || cp -R "${BUILD_STAGE}/frontend/dist" "${REPO_DIR}/frontend/dist.new" || {
      cd "$REPO_DIR" || true
      return 1
    }
  local version_file="${REPO_DIR}/frontend/public/version.json"
  cp "${BUILD_STAGE}/frontend/public/version.json" "${version_file}.new" || return 1
  if [[ -d "${REPO_DIR}/frontend/dist" ]]; then
    mv "${REPO_DIR}/frontend/dist" "${REPO_DIR}/frontend/dist.prev"
  fi
  mv "${REPO_DIR}/frontend/dist.new" "${REPO_DIR}/frontend/dist" || return 1
  mv "${version_file}.new" "$version_file" || return 1
  rm -rf "${REPO_DIR}/frontend/dist.prev"

  cd "$REPO_DIR" || true
  rm -rf "$BUILD_STAGE"
  return 0
}

check_health_with_retries() {
  local attempts=5
  local wait_sec=2
  sleep 3
  for _ in $(seq 1 "$attempts"); do
    if curl -sf --max-time 8 "$HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    sleep "$wait_sec"
  done
  return 1
}

# 2. Check remote changes cleanly
PREV_COMMIT="$(git rev-parse HEAD 2>/dev/null || true)"
git fetch origin main --quiet 2>/dev/null || exit 0
REMOTE_COMMIT="$(git rev-parse origin/main 2>/dev/null || true)"

if [[ -z "$PREV_COMMIT" || -z "$REMOTE_COMMIT" || "$PREV_COMMIT" == "$REMOTE_COMMIT" ]]; then
  exit 0
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Phát hiện commit mới trên origin/main ($PREV_COMMIT -> $REMOTE_COMMIT)"
CHANGED_FILES="$(git diff --name-only "$PREV_COMMIT" "$REMOTE_COMMIT" 2>/dev/null || true)"

if ! git reset --hard origin/main; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ❌ git reset --hard origin/main thất bại, giữ nguyên server hiện tại."
  exit 1
fi

# 3. Install dependencies & build BEFORE restarting live server
if echo "$CHANGED_FILES" | grep -q "^backend/requirements\.txt$"; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Cập nhật backend/requirements.txt..."
  if ! run_with_timeout 180 "$PIP_BIN" install -r "${REPO_DIR}/backend/requirements.txt" --quiet; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] ❌ pip install lỗi! Rollback source về $PREV_COMMIT và giữ server cũ."
    git reset --hard "$PREV_COMMIT" >/dev/null 2>&1 || true
    exit 1
  fi
fi

FRONTEND_CHANGED=0
NPM_INSTALL_NEEDED=0
if [[ -n "$CHANGED_FILES" ]]; then
  FRONTEND_CHANGED=1
  if echo "$CHANGED_FILES" | grep -qE "^frontend/(package\.json|package-lock\.json)$"; then
    NPM_INSTALL_NEEDED=1
  fi
  if ! rebuild_frontend "$NPM_INSTALL_NEEDED"; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] ❌ Build frontend lỗi! Tuyệt đối không restart server; rollback về $PREV_COMMIT."
    git reset --hard "$PREV_COMMIT" >/dev/null 2>&1 || true
    exit 1
  fi
fi

# 4. Restart server & verify healthcheck (auto-rollback on failure)
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Khởi động lại com.binmusic.pwa..."
launchctl kickstart -k "$PWA_LABEL"

if check_health_with_retries; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ✅ Auto-deploy thành công ($REMOTE_COMMIT) — Healthcheck 200 OK!"
  exit 0
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S')] ⚠️ Healthcheck thất bại sau khi deploy $REMOTE_COMMIT! Bắt đầu AUTO-ROLLBACK về $PREV_COMMIT..."
git reset --hard "$PREV_COMMIT" >/dev/null 2>&1 || true

if [[ "$FRONTEND_CHANGED" -eq 1 ]]; then
  rebuild_frontend "$NPM_INSTALL_NEEDED" || true
fi

if echo "$CHANGED_FILES" | grep -q "^backend/requirements\.txt$"; then
  run_with_timeout 180 "$PIP_BIN" install -r "${REPO_DIR}/backend/requirements.txt" --quiet || true
fi

launchctl kickstart -k "$PWA_LABEL"
if check_health_with_retries; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ✅ AUTO-ROLLBACK hoàn tất về $PREV_COMMIT — Web đã phục hồi 200 OK."
else
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ❌ AUTO-ROLLBACK xong nhưng server vẫn chưa phản hồi /api/health!"
fi
exit 1
