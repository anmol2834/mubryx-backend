@echo off
setlocal

set REDIS_DIR=C:\app\redis-bin
set REDIS_CLI=%REDIS_DIR%\redis-cli.exe
set PORT=6380

echo ========================================================
echo               Mubryx Redis Service Stopper
echo ========================================================
echo Stopping Redis on port %PORT%...

"%REDIS_CLI%" -p %PORT% shutdown nosave >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo [SUCCESS] Redis on port %PORT% stopped.
) else (
    echo [INFO] Redis does not appear to be running on port %PORT%.
)
echo ========================================================
