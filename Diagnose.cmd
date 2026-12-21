@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo Send versions, login type, stage and result code to the configured support host.
node src/support.ts diagnose
pause
