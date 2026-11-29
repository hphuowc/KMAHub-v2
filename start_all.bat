@echo off
setlocal EnableExtensions
chcp 65001 >nul
title KMA Hub - Launcher

echo ==============================================================================
echo   KMA Hub - Khoi dong dong thoi Backend (8000) va Frontend ReactJS (5173)
echo ==============================================================================
echo.

set "ROOT_DIR=%~dp0"
set "WORK_DIR=%ROOT_DIR:~0,-1%"

if not exist "%ROOT_DIR%start_backend.bat" (
    echo [ERROR] Khong tim thay "%ROOT_DIR%start_backend.bat".
    pause
    exit /b 1
)

if not exist "%ROOT_DIR%start_frontend.bat" (
    echo [ERROR] Khong tim thay "%ROOT_DIR%start_frontend.bat".
    pause
    exit /b 1
)

echo [INFO] Dang mo cua so Backend (FastAPI + MySQL)...
start "KMA Hub - Backend" /D "%WORK_DIR%" cmd /k start_backend.bat
ping -n 3 127.0.0.1 >nul

echo [INFO] Dang mo cua so Frontend ReactJS (Vite)...
start "KMA Hub - Frontend ReactJS" /D "%WORK_DIR%" cmd /k start_frontend.bat

echo.
echo   - Frontend ReactJS : http://localhost:5173
echo   - Backend API Docs : http://localhost:8000/api/docs
echo.
echo   Luu y: Hai dich vu dang chay tren 2 cua so rieng biet.
echo          Cua so Launcher nay se tu dong dong sau giay lat...
ping -n 4 127.0.0.1 >nul
endlocal
exit /b 0
