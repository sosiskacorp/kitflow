@echo off
cd /d "%~dp0"
echo Building SIZ Vault production bundle...
call npm run build
if errorlevel 1 exit /b 1
echo Starting local offline server on http://localhost:4174 ...
start "" "http://localhost:4174"
call npx vite preview --port 4174 --strictPort
