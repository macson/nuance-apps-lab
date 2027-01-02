@echo off
rem Sets up the call test when it is new or has changed, then starts it. Double-click to run.
setlocal
title Telegram call test
cd /d "%~dp0"
if not exist main.py goto zipped
if not exist start.py goto zipped
>> log.txt echo ==== %date% %time% start.bat
if not exist .venv\Scripts\python.exe goto setup
.venv\Scripts\python.exe -c "" >nul 2>&1
if errorlevel 1 goto setup
if not exist .venv\installed.txt goto install
fc /b requirements.txt .venv\installed.txt >nul 2>&1
if errorlevel 1 goto install
goto run

:setup
echo Looking for Python...
set "PY="
for %%V in (3.13 3.12 3.11 3.10 3.14) do if not defined PY call :try py -%%V
if not defined PY call :try py -3
if not defined PY call :try python
if not defined PY call :try python3
if not defined PY goto nopython
>> log.txt echo Using %PY%
echo Setting up. This happens once.
%PY% -m venv --clear .venv >> log.txt 2>&1
if errorlevel 1 goto failed

:install
echo Installing what it needs. This can take a few minutes...
.venv\Scripts\python.exe -m pip install --disable-pip-version-check -r requirements.txt >> log.txt 2>&1
if errorlevel 1 goto failed
copy /y requirements.txt .venv\installed.txt >nul

:run
echo Starting...
.venv\Scripts\python.exe start.py
goto end

:try
%* -c "import sys, platform; sys.exit(not ((3, 10) <= sys.version_info[:2] <= (3, 14) and sys.maxsize > 2**32 and platform.machine() == 'AMD64'))" >nul 2>&1
if not errorlevel 1 set "PY=%*"
exit /b 0

:zipped
echo.
echo PROBLEM: the other files are not next to start.bat.
echo Windows is probably running it from inside the zip.
echo Right-click the zip, choose "Extract All", open the new folder, and start it from there.
goto end

:nopython
>> log.txt echo No usable Python found
echo.
echo PROBLEM: no Python that works with this was found.
echo Install Python 3.13 (64-bit) from https://www.python.org/downloads/windows/
echo and then double-click start.bat again.
goto end

:failed
>> log.txt echo Setup failed
echo.
echo PROBLEM: setup did not finish. Check your internet connection and try again.
echo If it happens again, send the file log.txt from this folder.
goto end

:end
echo.
echo Press any key to close this window.
pause >nul
