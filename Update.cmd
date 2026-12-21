@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo Verify the signature and prepare a separate copy without launching it.
node src/support.ts update
pause
