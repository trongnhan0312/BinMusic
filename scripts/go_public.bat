@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0\.."
set "PORT=8000"
set "CLOUDFLARE_TUNNEL_TOKEN="

if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
    if /I "%%A"=="PORT" if not "%%B"=="" set "PORT=%%B"
    if /I "%%A"=="CLOUDFLARE_TUNNEL_TOKEN" set "CLOUDFLARE_TUNNEL_TOKEN=%%B"
  )
)

if not exist "backend\.venv\Scripts\python.exe" (
  python -m venv backend\.venv
  backend\.venv\Scripts\pip.exe install --upgrade -r backend\requirements.txt
)

if not exist "frontend\dist\index.html" (
  pushd frontend
  call npm install && call npm run build
  popd
)

curl -fsS http://127.0.0.1:%PORT%/api/health >nul 2>&1
if errorlevel 1 (
  if not exist "logs" mkdir logs
  echo Khoi dong server BinMusic o nen...
  start "" /B cmd /c "backend\.venv\Scripts\python.exe -m uvicorn backend.main:app --host 0.0.0.0 --port %PORT% --proxy-headers --forwarded-allow-ips=* > logs\server.log 2> logs\error.log"
  timeout /t 3 /nobreak >nul
)

set "MODE=%~1"
if "%MODE%"=="" (
  echo Chon che do public HTTPS:
  echo   1^) Tailscale Funnel ^(link co dinh vinh vien^)
  echo   2^) Cloudflare Quick Tunnel ^(chay ngay khong can tai khoan^)
  echo   3^) Cloudflare Named Tunnel ^(dung CLOUDFLARE_TUNNEL_TOKEN trong .env^)
  set /p MODE="Nhap lua chon [1/2/3] (mac dinh 1): "
)
if "%MODE%"=="" set "MODE=1"

if "%MODE%"=="1" (
  where tailscale >nul 2>&1
  if errorlevel 1 (
    echo Khong tim thay tailscale CLI. Cai tai https://tailscale.com/download/windows
    exit /b 1
  )
  tailscale funnel --bg %PORT%
  tailscale funnel status
  exit /b 0
)

if "%MODE%"=="2" (
  where cloudflared >nul 2>&1
  if errorlevel 1 (
    echo Khong tim thay cloudflared. Cai bang: winget install Cloudflare.cloudflared
    exit /b 1
  )
  cloudflared tunnel --url http://127.0.0.1:%PORT%
  exit /b 0
)

if "%MODE%"=="3" (
  if "%CLOUDFLARE_TUNNEL_TOKEN%"=="" (
    echo Thieu CLOUDFLARE_TUNNEL_TOKEN trong .env
    exit /b 1
  )
  cloudflared tunnel run --token %CLOUDFLARE_TUNNEL_TOKEN%
  exit /b 0
)

echo Lua chon khong hop le: %MODE%
exit /b 1
