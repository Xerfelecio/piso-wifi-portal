@echo off
title Piso Wi-Fi Portal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [!] Node.js was not found.
  echo     Install Node.js 22.5 or newer from https://nodejs.org
  echo.
  pause
  exit /b 1
)

echo ============================================
echo   Piso Wi-Fi Portal
echo ============================================
echo   Portal : http://localhost:8000
echo   Admin  : http://localhost:8000/dashboard-admin.html
echo.
echo   Keep this window open. Press Ctrl+C to stop.
echo ============================================
echo.

node "%~dp0server\server.js"

echo.
echo Server stopped.
pause
