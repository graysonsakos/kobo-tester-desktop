@echo off
REM Double-click to start Kobo Tester Desktop (requires Node.js 18+ from https://nodejs.org)
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Download the LTS version from https://nodejs.org and try again.
  pause
  exit /b 1
)
node server.js
pause
