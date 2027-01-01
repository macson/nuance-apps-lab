@echo off
rem Sets up the call test when it is new or has changed, then starts it. Double-click to run.
cd /d "%~dp0"
fc /b requirements.txt .venv\installed.txt >nul 2>&1
if not errorlevel 1 goto run
if not exist .venv\Scripts\python.exe py -3 -m venv .venv
if errorlevel 1 goto failed
.venv\Scripts\python -m pip install -r requirements.txt
if errorlevel 1 goto failed
copy /y requirements.txt .venv\installed.txt >nul
:run
.venv\Scripts\python main.py
pause
exit /b
:failed
echo.
echo Setup failed. Install Python from https://www.python.org/downloads/ and try again.
pause
