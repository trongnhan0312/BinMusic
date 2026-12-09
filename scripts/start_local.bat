@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0\.."
set "PORT=8000"

if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
    if /I "%%A"=="PORT" if not "%%B"=="" set "PORT=%%B"
    if /I "%%A"=="ACCESS_PASSCODE" set "ACCESS_PASSCODE=%%B"
  )
)

if not exist "backend\.venv\Scripts\python.exe" (
  echo Dang tao backend\.venv va cai dependencies...
  python -m venv backend\.venv
  backend\.venv\Scripts\pip.exe install --upgrade -r backend\requirements.txt
)

if not exist "frontend\dist\index.html" (
  echo Dang build frontend PWA...
  pushd frontend
  call npm install && call npm run build
  popd
)

for /f "tokens=2 delims=:" %%I in ('ipconfig ^| findstr /R /C:"IPv4 Address"') do (
  set "LAN_IP=%%I"
  set "LAN_IP=!LAN_IP: =!"
  goto :found_ip
)
:found_ip
if not defined LAN_IP set "LAN_IP=127.0.0.1"

echo ==================================================
echo  BinMusic Self-Host Server
echo  Local : http://127.0.0.1:%PORT%
echo  Wi-Fi : http://%LAN_IP%:%PORT%
echo ==================================================

backend\.venv\Scripts\python.exe -m uvicorn backend.main:app --host 0.0.0.0 --port %PORT% --proxy-headers --forwarded-allow-ips="*"
