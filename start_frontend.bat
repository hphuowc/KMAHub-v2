@echo off
setlocal EnableExtensions
chcp 65001 >nul
title KMA Hub - Frontend ReactJS (Port 5173)

echo ==============================================================================
echo   KMA Hub - Khoi dong Frontend ReactJS - Vite Port 5173
echo ==============================================================================
echo.

set "ROOT_DIR=%~dp0"
set "FRONTEND_DIR=%ROOT_DIR%frontend"
if not exist "%FRONTEND_DIR%\package.json" set "FRONTEND_DIR=%ROOT_DIR%..\frontend"

if not exist "%FRONTEND_DIR%\package.json" (
    echo [ERROR] Khong tim thay file "%FRONTEND_DIR%\package.json".
    echo.
    pause
    exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Khong tim thay Node.js trong PATH he thong.
    echo         Vui long cai Node.js LTS tai https://nodejs.org
    echo.
    pause
    exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Khong tim thay npm trong PATH he thong.
    echo.
    pause
    exit /b 1
)

set "PORT_PIDS= "
for /f "tokens=5" %%P in ('netstat -ano 2^>nul ^| findstr /R /C:":5173 .*LISTENING"') do (
    if not "%%P"=="0" call :append_pid "%%P"
)

if "%PORT_PIDS%"==" " goto :start_server

:port_busy
echo [WARN] Cong 5173 dang duoc su dung boi PID:%PORT_PIDS%
set "KILL_CHOICE="
set /p "KILL_CHOICE=Ban co muon tat tien trinh cu tren cong 5173 va khoi dong lai? [Y/N]: "
if /I not "%KILL_CHOICE%"=="Y" goto :keep_existing

for %%P in (%PORT_PIDS%) do (
    taskkill /F /T /PID %%P >nul 2>&1
)
ping -n 2 127.0.0.1 >nul
goto :start_server

:keep_existing
echo [INFO] Giu nguyen tien trinh hien tai. Frontend san sang tai:
echo        http://localhost:5173
echo.
pause
exit /b 0

:start_server
pushd "%FRONTEND_DIR%"

if not exist "node_modules" (
    echo [INFO] Chua co node_modules, dang chay npm install...
    call npm install
    if errorlevel 1 (
        echo.
        echo [ERROR] npm install that bai. Vui long kiem tra mang va Node.js.
        popd
        pause
        exit /b 1
    )
)

echo [INFO] Thu muc lam viec: "%FRONTEND_DIR%"
echo [INFO] Web ReactJS: http://localhost:5173
echo [INFO] Proxy API  : http://localhost:5173/api -^> http://localhost:8000/api
echo.

call npm run dev
set "EXIT_CODE=%errorlevel%"
popd

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] Frontend Vite dung dot ngot voi ma loi %EXIT_CODE%.
)

echo.
pause
exit /b %EXIT_CODE%

:append_pid
set "CAND=%~1"
echo(%PORT_PIDS%| findstr /C:" %CAND% " >nul 2>&1
if errorlevel 1 set "PORT_PIDS=%PORT_PIDS%%CAND% "
goto :eof
