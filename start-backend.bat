@echo off
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"
chcp 65001 >nul 2>&1

set "RUN_MODE=supervisor"
set "FORCE_BUILD=0"
set "NO_PAUSE=0"

:parse_args
if "%~1"=="" goto :args_done
if /I "%~1"=="--once" set "RUN_MODE=once"
if /I "%~1"=="--no-watch" set "RUN_MODE=once"
if /I "%~1"=="--build" set "FORCE_BUILD=1"
if /I "%~1"=="--no-pause" set "NO_PAUSE=1"
shift
goto :parse_args

:args_done
rem Resolve configured HTTP port from .env (default 3000)
set "APP_PORT=3000"
if exist ".env" (
    for /f "usebackq tokens=1,* delims==" %%A in (`findstr /R /B /C:"PORT=" ".env"`) do (
        set "RAW_PORT=%%~B"
        set "RAW_PORT=!RAW_PORT:"=!"
        set "RAW_PORT=!RAW_PORT:'=!"
        if not "!RAW_PORT!"=="" set "APP_PORT=!RAW_PORT!"
    )
)

title Mubryx Backend Server (Port %APP_PORT% - Neon Resilient)

echo ============================================================================
echo          Mubryx Backend Launcher (Redis 6380 + Neon DB Keep-Alive)
echo ============================================================================
echo [ENV]  Working Directory : %CD%
echo [ENV]  HTTP API Port     : %APP_PORT%
echo [ENV]  Supervisor Mode   : %RUN_MODE%

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js was not found in PATH.
    goto :fatal_exit
)

rem Ensure Windows prefers IPv4 first and applies Neon-safe pool/keepalive settings
echo "%NODE_OPTIONS%" | findstr /C:"--dns-result-order=ipv4first" >nul 2>&1
if errorlevel 1 (
    if "%NODE_OPTIONS%"=="" (
        set "NODE_OPTIONS=--dns-result-order=ipv4first"
    ) else (
        set "NODE_OPTIONS=%NODE_OPTIONS% --dns-result-order=ipv4first"
    )
)
if "%DATABASE_POOL_MAX%"=="" set "DATABASE_POOL_MAX=10"
if "%DATABASE_IDLE_TIMEOUT_MS%"=="" set "DATABASE_IDLE_TIMEOUT_MS=25000"
if "%DATABASE_KEEPALIVE_INTERVAL_MS%"=="" set "DATABASE_KEEPALIVE_INTERVAL_MS=45000"

echo [NET]  NODE_OPTIONS                = %NODE_OPTIONS%
echo [DB]   DATABASE_POOL_MAX           = %DATABASE_POOL_MAX%
echo [DB]   DATABASE_IDLE_TIMEOUT_MS    = %DATABASE_IDLE_TIMEOUT_MS% ms
echo [DB]   DATABASE_KEEPALIVE_INTERVAL = %DATABASE_KEEPALIVE_INTERVAL_MS% ms

rem 1. Ensure local Redis (port 6380) is online before NestJS boots
if exist "%~dp0start-redis.bat" (
    echo.
    echo [STEP 1/4] Verifying local Redis ^(Port 6380^)...
    call "%~dp0start-redis.bat"
) else (
    echo [WARN] start-redis.bat not found; assuming Redis is already running.
)

rem 2. Build TypeScript output if missing, --build requested, or source is newer than dist\main.js
echo.
echo [STEP 2/4] Checking TypeScript build ^(dist\main.js^)...
set "NEED_BUILD=%FORCE_BUILD%"
if not exist "dist\main.js" set "NEED_BUILD=1"
if "!NEED_BUILD!"=="0" (
    powershell -NoProfile -Command "$d=(Get-Item 'dist\main.js').LastWriteTime; $n=Get-ChildItem src,prisma -Recurse -File -Exclude *.spec.ts | Where-Object { $_.LastWriteTime -gt $d } | Select-Object -First 1; if ($n) { exit 1 } else { exit 0 }" >nul 2>&1
    if errorlevel 1 set "NEED_BUILD=1"
)
if "!NEED_BUILD!"=="1" (
    echo [BUILD] Source changed or dist missing. Running npm run build...
    call npm.cmd run build
    if errorlevel 1 (
        echo [ERROR] Build failed. Fix TypeScript/Prisma errors before launching.
        goto :fatal_exit
    )
    echo [OK] Build completed.
) else (
    echo [OK] dist\main.js is up to date.
)

set /a RESTART_COUNT=0

:preflight
rem 3. Clear any stale process still bound to APP_PORT to prevent EADDRINUSE
echo.
echo [STEP 3/4] Checking port %APP_PORT%...
for /f "tokens=5" %%P in ('netstat -ano 2^>nul ^| findstr /R /C:":%APP_PORT% .*LISTENING"') do (
    if not "%%P"=="0" (
        echo [PORT] Stopping stale process PID %%P on port %APP_PORT%...
        taskkill /F /PID %%P >nul 2>&1
        ping -n 2 127.0.0.1 >nul
    )
)
echo [OK] Port %APP_PORT% is clear.

rem 3b. If .env targets the local RDS SSH tunnel (127.0.0.1:15432), ensure it is listening
if exist ".env" (
    findstr /C:"127.0.0.1:15432" ".env" >nul 2>&1
    if not errorlevel 1 (
        netstat -ano 2>nul | findstr /R /C:":15432 .*LISTENING" >nul 2>&1
        if errorlevel 1 (
            if exist "%~dp0start-rds-tunnel.bat" (
                echo [TUNNEL] Launching RDS SSH tunnel on 127.0.0.1:15432...
                start "Mubryx RDS SSH Tunnel" /MIN "%~dp0start-rds-tunnel.bat"
                ping -n 4 127.0.0.1 >nul
            )
        ) else (
            echo [OK] RDS SSH tunnel already listening on 127.0.0.1:15432.
        )
    )
)

rem 4. Verify PostgreSQL connection before starting NestJS
echo.
echo [STEP 4/4] Verifying PostgreSQL connection...
set /a DB_TRY=0
set /a DB_MAX=8

:db_check_loop
set /a DB_TRY+=1
node "%~dp0scripts\neon-preflight.js"
set "DB_RC=%ERRORLEVEL%"
if "%DB_RC%"=="0" goto :launch_backend
if "%DB_RC%"=="2" goto :fatal_exit
if %DB_TRY% GEQ %DB_MAX% (
    echo [ERROR] Could not reach Neon PostgreSQL after %DB_MAX% attempts.
    if /I "%RUN_MODE%"=="once" goto :fatal_exit
    echo [WAIT]  Retrying Neon DB check in 5 seconds...
    ping -n 6 127.0.0.1 >nul
    set /a DB_TRY=0
    goto :db_check_loop
)
echo [DB]    Waiting 3s for Neon compute wakeup ^(!DB_TRY!/%DB_MAX%^)...
ping -n 4 127.0.0.1 >nul
goto :db_check_loop

:launch_backend
echo.
echo ============================================================================
echo   Starting Mubryx Backend ^(node dist/main^) - %DATE% %TIME%
if %RESTART_COUNT% GTR 0 echo   Auto-recovery restart #%RESTART_COUNT%
echo ============================================================================
node dist/main
set "APP_EXIT=%ERRORLEVEL%"

if "%APP_EXIT%"=="0" (
    echo.
    echo [INFO] Mubryx Backend exited cleanly ^(code 0^).
    goto :clean_exit
)

echo.
echo [WARN] Mubryx Backend exited unexpectedly with code %APP_EXIT%.
if /I "%RUN_MODE%"=="once" goto :fatal_exit

set /a RESTART_COUNT+=1
echo [SUPERVISOR] Ensuring Redis & Neon DB before automatic restart in 4 seconds...
echo [SUPERVISOR] Press Ctrl+C to stop.
ping -n 5 127.0.0.1 >nul
if exist "%~dp0start-redis.bat" call "%~dp0start-redis.bat" >nul 2>&1
goto :preflight

:fatal_exit
echo.
echo [FAILED] Backend startup aborted.
if "%NO_PAUSE%"=="0" pause
exit /b 1

:clean_exit
exit /b 0
