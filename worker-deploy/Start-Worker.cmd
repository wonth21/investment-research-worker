@echo off
setlocal
where node >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 22.13 or newer from https://nodejs.org and try again.
  pause
  exit /b 1
)
node "%~dp0..\worker\resident\start-local.mjs"
set "WORKER_EXIT=%ERRORLEVEL%"
if not "%WORKER_EXIT%"=="0" pause
exit /b %WORKER_EXIT%
