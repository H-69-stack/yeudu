@echo off
setlocal enabledelayedexpansion
title 文献系统停止器
set found=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":7317" ^| findstr "LISTENING"') do (
  set found=1
  taskkill /f /pid %%p >nul 2>&1
  echo 已结束 pid=%%p
)
if "!found!"=="0" echo 7317 端口当前没有在跑的服务。
timeout /t 2 /nobreak >nul