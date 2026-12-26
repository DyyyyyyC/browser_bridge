@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
cd /d "%~dp0"

if "%PYTHON_EXE%"=="" set "PYTHON_EXE=python"
if exist "%~dp0.venv\Scripts\python.exe" (
  set "PYTHON_EXE=%~dp0.venv\Scripts\python.exe"
)

rem Check for existing processes on target port / bridge_server.py and prompt before restart.
"%PYTHON_EXE%" scripts\check_running.py %*
if errorlevel 1 (
  pause
  exit /b 1
)

rem Secure defaults: no hardcoded public tokens.
rem If BRIDGE_EXTENSION_TOKEN / BRIDGE_API_TOKEN are unset, the server generates
rem random high-entropy tokens on first run and saves them to data\tokens.json.
"%PYTHON_EXE%" sdk\python\bridge_server.py --host 127.0.0.1 --port 18765 %*
pause
