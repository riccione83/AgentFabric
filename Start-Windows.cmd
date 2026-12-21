@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if exist ".codex-cli\node_modules\@openai\codex\bin\codex.js" goto startworker
echo Install Codex 0.178.0 from npm for this copy of AgentFabric only.
echo Use the default model without config.toml and keep your existing login.
choice /C YN /M "Install local CLI? Choose N to use your existing CLI"
if not "%ERRORLEVEL%"=="1" goto startworker
if not exist ".codex-cli" mkdir ".codex-cli" || goto failed
call npm.cmd install --prefix ".codex-cli" --no-save --package-lock=false --ignore-scripts --include=optional --no-audit --no-fund @openai/codex@0.178.0
if errorlevel 1 goto failed
:startworker
node src/worker.ts --check-and-serve 4
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
