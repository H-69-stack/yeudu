@echo off
setlocal enabledelayedexpansion
title 文献系统启动器
set "ROOT=%~dp0"
set "CODE=%ROOT%app"
if not exist "%CODE%\server\index.js" goto nofile

echo.
echo ==== 文献阅读系统工作台 ====
echo.

set "KILLED="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":7317" ^| findstr "LISTENING"') do (
  echo [1/3] 结束占用 7317 的旧进程 pid=%%p
  set "KILLED=1"
  taskkill /f /pid %%p >nul 2>&1
)
if defined KILLED (
  rem 等旧进程把日志文件句柄放开，否则下面的 move 会失败
  timeout /t 1 /nobreak >nul
)

if not exist "%CODE%\.tmp" mkdir "%CODE%\.tmp"
cd /d "%CODE%"

rem 上一轮的控制台日志先归档，免得被覆盖后没法回溯
if exist ".tmp\server.out.log" move /y ".tmp\server.out.log" ".tmp\server.out.prev.log" >nul 2>&1
if exist ".tmp\server.err.log" move /y ".tmp\server.err.log" ".tmp\server.err.prev.log" >nul 2>&1

echo [2/3] 静默启动服务（不弹窗口、任务栏不留 cmd）
rem 用 PowerShell 的 Start-Process -WindowStyle Hidden 拉起 node：
rem   - 没有可见控制台，启动完成后本窗口自己关掉，系统照常运行
rem   - stdout/stderr 落到 app\.tmp\server.out.log / server.err.log
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "Start-Process -FilePath 'node.exe' -ArgumentList '--no-warnings','server\index.js' -WindowStyle Hidden -RedirectStandardOutput '.tmp\server.out.log' -RedirectStandardError '.tmp\server.err.log'"

echo [3/3] 等待服务就绪 ...
set /a n=0
:wait
set /a n+=1
curl -s -o nul -m 2 http://127.0.0.1:7317/api/health
if not errorlevel 1 goto ready
if !n! geq 40 goto fail
timeout /t 1 /nobreak >nul
goto wait

:ready
start "" "http://127.0.0.1:7317/"
echo.
echo 已启动：http://127.0.0.1:7317/
echo 停止服务：双击 停止.cmd
timeout /t 2 /nobreak >nul
exit /b 0

:fail
echo.
echo 启动超时：服务在 40 秒内没有回应健康检查。
echo 控制台输出：%CODE%\.tmp\server.out.log
echo 控制台错误：%CODE%\.tmp\server.err.log
echo 应用日志：  %CODE%\data\logs\
echo.
echo 想直接看报错，可手动前台启动：
echo   cd /d "%CODE%"
echo   node --no-warnings server\index.js
echo.
pause
exit /b 1

:nofile
echo 找不到 %CODE%\server\index.js
echo 请把 启动.cmd 放在项目根目录（与 app 同级）。
pause
exit /b 1
