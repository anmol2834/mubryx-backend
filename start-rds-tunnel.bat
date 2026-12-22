@echo off
setlocal EnableExtensions

title Mubryx RDS SSH Tunnel (127.0.0.1:15432)

netstat -ano 2>nul | findstr /R /C:":15432 .*LISTENING" >nul 2>&1
if not errorlevel 1 (
    echo [OK] SSH tunnel is already listening on 127.0.0.1:15432.
    exit /b 0
)

set "SSH_KEY=C:\Users\anmol\mubryx aws\mubryxmumbai.pem"
if not exist "%SSH_KEY%" (
    echo [ERROR] SSH key not found: %SSH_KEY%
    pause
    exit /b 1
)

echo ============================================================================
echo   Starting Mubryx RDS SSH Tunnel (127.0.0.1:15432 -> AWS RDS Mumbai:5432)
echo   Keep this window open while running local backend against RDS.
echo ============================================================================

ssh -i "%SSH_KEY%" -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o TCPKeepAlive=yes -N -L 127.0.0.1:15432:database-2.cluster-cfaekauaagxx.ap-south-1.rds.amazonaws.com:5432 ubuntu@ec2-65-0-73-26.ap-south-1.compute.amazonaws.com
