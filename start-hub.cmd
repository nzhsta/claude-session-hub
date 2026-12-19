@echo off
setlocal
cd /d "%~dp0"
title Claude Session Hub

curl.exe -s -o nul --max-time 1 "http://127.0.0.1:4317/api/bootstrap"
if not errorlevel 1 (
  echo Session Hub is already running. Opening browser...
  start "" "http://127.0.0.1:4317"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

if not exist "dist\server\src\server\index.js" (
  echo First run: installing dependencies and building...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo Failed to install dependencies.
    pause
    exit /b 1
  )
  call npm run build
  if errorlevel 1 (
    echo Build failed.
    pause
    exit /b 1
  )
)

set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

echo Session Hub is starting. The browser will open in a moment.
echo Keep this window open. Close it or press Ctrl+C to stop the service.
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:4317'"
"%NODE_EXE%" "dist\server\src\server\index.js"
echo.
echo Service stopped.
pause
