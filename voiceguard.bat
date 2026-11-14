@echo off
title MicGuard
cd /d "%~dp0"

rem --- Check Node.js is installed ---
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get it from https://nodejs.org and run this again.
  pause
  exit /b 1
)

rem --- Make sure .env exists and has a token ---
if not exist ".env" (
  if exist ".env.example" copy ".env.example" ".env" >nul
  echo Created .env - open it, paste your bot token after DISCORD_TOKEN=, then run this again.
  start "" notepad ".env"
  pause
  exit /b 1
)
findstr /r /c:"^DISCORD_TOKEN=..*" ".env" >nul
if errorlevel 1 (
  echo DISCORD_TOKEN is empty in .env - paste your bot token there, then run this again.
  start "" notepad ".env"
  pause
  exit /b 1
)

rem --- Install dependencies the first time ---
set "NEED_INSTALL="
if not exist "node_modules" set "NEED_INSTALL=1"
if not exist "node_modules\better-sqlite3" set "NEED_INSTALL=1"
if defined NEED_INSTALL (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

rem --- Work out the control page port (WEB_PORT in .env, default 3000) ---
set "PORT=3000"
for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
  if /i "%%A"=="WEB_PORT" set "PORT=%%B"
)

rem --- Open the control page once the bot has had a moment to start ---
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 4; Start-Process 'http://localhost:%PORT%'"

echo Starting MicGuard. Keep this window open; press Ctrl+C to stop.
echo.
call npm start

echo.
echo MicGuard has stopped.
pause
