@echo off
rem 可见模式：保留控制台窗口并落一份日志到 logs\proxy-YYYYMMDD.log
setlocal
cd /d "%~dp0"
set "PORT=%~1"
if "%PORT%"=="" set "PORT=8787"
if not exist logs mkdir logs
set "LOG=logs\proxy-%date:~0,4%%date:~5,2%%date:~8,2%.log"
python -m yk_proxy --host 127.0.0.1 --port %PORT% --accounts-dir accounts --usage-dir usage 2>&1 | powershell -NoProfile -Command "$input | Tee-Object -FilePath '%LOG%' -Append"
pause