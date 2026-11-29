@echo off
setlocal EnableExtensions
chcp 65001 >nul
title KMA Hub - Backend Server (Port 8000)

echo ==============================================================================
echo   KMA Hub - Khoi dong Backend Server (FastAPI + MySQL)
echo ==============================================================================
echo.

set "ROOT_DIR=%~dp0"
set "BACKEND_DIR=%ROOT_DIR%backend"
if not exist "%BACKEND_DIR%\app\main.py" set "BACKEND_DIR=%ROOT_DIR%..\backend"

if not exist "%BACKEND_DIR%\app\main.py" (
    echo [ERROR] Khong tim thay thu muc backend\app\main.py.
    echo         Duong dan hien tai: "%ROOT_DIR%"
    echo.
    pause
    exit /b 1
)

set "PYTHON_EXE="
if exist "%BACKEND_DIR%\.venv\Scripts\python.exe" set "PYTHON_EXE=%BACKEND_DIR%\.venv\Scripts\python.exe"
if not defined PYTHON_EXE if exist "%BACKEND_DIR%\venv\Scripts\python.exe" set "PYTHON_EXE=%BACKEND_DIR%\venv\Scripts\python.exe"
if not defined PYTHON_EXE if exist "%ROOT_DIR%.venv\Scripts\python.exe" set "PYTHON_EXE=%ROOT_DIR%.venv\Scripts\python.exe"
if not defined PYTHON_EXE (
    where python >nul 2>&1
    if not errorlevel 1 set "PYTHON_EXE=python"
)
if not defined PYTHON_EXE (
    where py >nul 2>&1
    if not errorlevel 1 set "PYTHON_EXE=py"
)

if not defined PYTHON_EXE (
    echo [ERROR] Khong tim thay Python trong .venv hoac PATH he thong.
    echo         Vui long cai Python 3.10+ hoac tao moi truong .venv.
    echo.
    pause
    exit /b 1
)

echo [INFO] Python: "%PYTHON_EXE%"

"%PYTHON_EXE%" -c "import uvicorn" >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Moi truong Python hien tai chua cai dat thu vien 'uvicorn'.
    echo         Hay chay lenh sau trong thu muc backend:
    echo         "%PYTHON_EXE%" -m pip install -r requirements.txt
    echo.
    pause
    exit /b 1
)

if not exist "%BACKEND_DIR%\.env" (
    echo [WARN] Chua tim thay file "%BACKEND_DIR%\.env".
    echo        Hay sao chep tu .env.example va dien thong tin MySQL neu can.
    echo.
)

set "PORT_PIDS= "
for /f "tokens=5" %%P in ('netstat -ano 2^>nul ^| findstr /R /C:":8000 .*LISTENING"') do (
    if not "%%P"=="0" call :append_pid "%%P"
)

if "%PORT_PIDS%"==" " goto :start_server

:port_busy
echo [WARN] Cong 8000 dang duoc su dung boi PID:%PORT_PIDS%
set "KILL_CHOICE="
set /p "KILL_CHOICE=Ban co muon tat tien trinh cu tren cong 8000 va khoi dong lai? [Y/N]: "
if /I not "%KILL_CHOICE%"=="Y" goto :keep_existing

for %%P in (%PORT_PIDS%) do (
    taskkill /F /T /PID %%P >nul 2>&1
)
ping -n 2 127.0.0.1 >nul
goto :start_server

:keep_existing
echo [INFO] Giu nguyen tien trinh hien tai. Backend san sang tai:
echo        http://localhost:8000/api/docs
echo.
pause
exit /b 0

:start_server
echo [INFO] Thu muc lam viec: "%BACKEND_DIR%"
echo [INFO] API Docs: http://localhost:8000/api/docs
echo.

pushd "%BACKEND_DIR%"
"%PYTHON_EXE%" -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
set "EXIT_CODE=%errorlevel%"
popd

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] Backend dung dot ngot voi ma loi %EXIT_CODE%.
)

echo.
pause
exit /b %EXIT_CODE%

:append_pid
set "CAND=%~1"
echo(%PORT_PIDS%| findstr /C:" %CAND% " >nul 2>&1
if errorlevel 1 set "PORT_PIDS=%PORT_PIDS%%CAND% "
goto :eof
