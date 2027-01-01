@echo off
rem Sets up the call test the first time, then starts it. Double-click to run.
cd /d "%~dp0"
if not exist .venv\ready (
  py -3 -m venv .venv || goto failed
  .venv\Scripts\python -m pip install -r requirements.txt || goto failed
  echo ok> .venv\ready
)
.venv\Scripts\python main.py
pause
exit /b
:failed
echo.
echo Setup failed. Install Python from https://www.python.org/downloads/ and try again.
pause
