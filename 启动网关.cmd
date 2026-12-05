@echo off
rem ============================================================
rem  希沃一刻网关 - 后台启动（无控制台窗口）
rem  用法：双击，或  启动网关.cmd [端口]
rem  已在运行时会直接打开看板，不会起第二个实例
rem ============================================================
setlocal
cd /d "%~dp0"

set "PORT=%~1"
if "%PORT%"=="" set "PORT=8787"

if not exist logs mkdir logs

netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul
if not errorlevel 2 if not errorlevel 1 (
  echo [info] %PORT% 已在监听，直接打开看板
  start "" http://127.0.0.1:%PORT%/
  exit /b 0
)

set "PYW=pythonw"
where pythonw >nul 2>nul
if errorlevel 1 set "PYW=python"

rem pythonw 没有控制台，所以日志只落在看板的「运行日志」页（内存缓冲）。
rem 要长期留档就改用带日志重定向的可见模式：启动网关-可见.cmd
start "" "%PYW%" -m yk_proxy --host 127.0.0.1 --port %PORT% --accounts-dir accounts --usage-dir usage
echo [info] 正在启动 http://127.0.0.1:%PORT%/  面板密码 admin
timeout /t 4 >nul
start "" http://127.0.0.1:%PORT%/
exit /b 0
