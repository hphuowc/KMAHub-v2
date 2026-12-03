@echo off
setlocal EnableExtensions
chcp 65001 >nul
title KMA Hub - Mobile HTTPS Tunnel (iPhone & Android Camera + GPS)

echo ==============================================================================
echo   KMA Hub - Khoi dong che do HTTPS chung chi that cho iPhone & Android
echo ==============================================================================
echo.

set "ROOT_DIR=%~dp0"
set "WORK_DIR=%ROOT_DIR:~0,-1%"

set "CF_EXE="
where cloudflared >nul 2>&1
if not errorlevel 1 set "CF_EXE=cloudflared"
if not defined CF_EXE if exist "C:\Program Files (x86)\cloudflared\cloudflared.exe" set "CF_EXE=C:\Program Files (x86)\cloudflared\cloudflared.exe"
if not defined CF_EXE if exist "C:\Program Files\cloudflared\cloudflared.exe" set "CF_EXE=C:\Program Files\cloudflared\cloudflared.exe"

if not defined CF_EXE (
    echo [ERROR] Chua cai dat cloudflared. Chay lenh sau trong PowerShell de cai:
    echo         winget install --id Cloudflare.cloudflared
    echo.
    pause
    exit /b 1
)

echo [INFO] Dang mo Backend (FastAPI + MySQL) tai cong 8000...
start "KMA Hub - Backend" /D "%WORK_DIR%" cmd /k start_backend.bat
ping -n 3 127.0.0.1 >nul

echo [INFO] Dang mo Frontend ReactJS (Vite) tai cong 5173...
start "KMA Hub - Frontend" /D "%WORK_DIR%" cmd /k start_frontend.bat
ping -n 3 127.0.0.1 >nul

echo [INFO] Dang tao duong ham HTTPS chung chi that (Cloudflare Tunnel)...
echo        Hay copy duong link "https://....trycloudflare.com" ben duoi va mo bang Safari/Chrome tren dien thoai!
echo.
"%CF_EXE%" tunnel --url http://127.0.0.1:5173
pause
endlocal
exit /b 0
