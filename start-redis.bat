@echo off
setlocal

set REDIS_DIR=C:\app\redis-bin
set CONF_FILE=%REDIS_DIR%\redis.windows.conf
set REDIS_SERVER=%REDIS_DIR%\redis-server.exe
set REDIS_CLI=%REDIS_DIR%\redis-cli.exe
set PORT=6380

echo ========================================================
echo               Mubryx Redis Service Starter              
echo ========================================================

rem Check if Redis is already responding on port 6380
"%REDIS_CLI%" -p %PORT% ping >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo [OK] Redis is already running on port %PORT%!
    echo Redis response:
    "%REDIS_CLI%" -p %PORT% ping
    goto :done
)

rem Check if foreground mode was requested
if "%1"=="--foreground" goto :run_foreground
if "%1"=="-f" goto :run_foreground

echo Starting Redis server on port %PORT% in a separate window...
start "Mubryx Redis (Port %PORT%)" "%REDIS_SERVER%" "%CONF_FILE%" --port %PORT% --bind 127.0.0.1

echo Verifying Redis startup...
ping -n 3 127.0.0.1 >nul

"%REDIS_CLI%" -p %PORT% ping >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo [SUCCESS] Redis is online and ready on port %PORT%!
    echo Redis response:
    "%REDIS_CLI%" -p %PORT% ping
) else (
    echo [NOTICE] Redis process started. Testing connection:
    "%REDIS_CLI%" -p %PORT% ping
)
goto :done

:run_foreground
echo Starting Redis server in current console (Press Ctrl+C to stop)...
"%REDIS_SERVER%" "%CONF_FILE%" --port %PORT% --bind 127.0.0.1

:done
echo ========================================================
