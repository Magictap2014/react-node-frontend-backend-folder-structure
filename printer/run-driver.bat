@echo off
rem Start the printer driver on Windows and connect it to the server. Installs dependencies the first time.
rem Frees the driver port first if another process is holding it.
cd /d "%~dp0"

rem Port order: --port flag, then DRIVER_PORT in the environment, then DRIVER_PORT in printer\.env, then 9123.
set "PORT=%DRIVER_PORT%"
if "%PORT%"=="" if exist ".env" for /f "usebackq tokens=1,* delims==" %%a in (".env") do if /i "%%a"=="DRIVER_PORT" set "PORT=%%b"
if "%PORT%"=="" set "PORT=9123"
set "prev="
for %%a in (%*) do (
  if "%prev%"=="--port" set "PORT=%%~a"
  set "prev=%%~a"
)

call :release_port
if errorlevel 1 (pause & exit /b 1)

where node >nul 2>nul || (echo Node.js 18+ is required: https://nodejs.org & pause & exit /b 1)
if not exist node_modules call npm install --no-audit --no-fund || (pause & exit /b 1)
node connect-driver.js %*
pause
exit /b 0

:release_port
set "FOUND="
for /f "tokens=5" %%p in ('netstat -ano -p tcp ^| findstr /R /C:":%PORT% .*LISTENING"') do (
  set "FOUND=1"
  echo Port %PORT% is in use by PID %%p. Releasing it...
  taskkill /PID %%p /F >nul 2>nul
)
if not defined FOUND exit /b 0
timeout /t 1 /nobreak >nul
netstat -ano -p tcp | findstr /R /C:":%PORT% .*LISTENING" >nul && (
  echo Could not free port %PORT%. Stop the program using it and try again.
  exit /b 1
)
echo Port %PORT% is free.
exit /b 0
