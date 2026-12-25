@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Aliyev AI Bot - Production Telegram Bot
echo ======================================================
echo       ALIYEV AI - PRODUCTION BOT ISHGA TUSHMOQDA
echo ======================================================
echo.

echo [1/4] Orqa fonda qolib ketgan eski bot jarayoni tekshirilmoqda...
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":7860" ^| findstr "LISTENING"') do (
    echo Eski bot jarayoni to'xtatilmoqda [PID: %%a]...
    taskkill /F /PID %%a >nul 2>&1
)

if not exist "node_modules" goto install_deps
goto run_tests

:install_deps
echo [2/4] Node.js paketlar o'rnatilmoqda...
call npm install
if errorlevel 1 (
    echo XATOLIK: npm install muvaffaqiyatsiz tugadi!
    pause
    exit /b 1
)

:run_tests
echo [3/4] Algoritm testlari tekshirilmoqda...
call npm test
if errorlevel 1 (
    echo DIQQAT: Testda xatolik bor, yuqoridagi xabarni tekshiring!
    pause
    exit /b 1
)

:run_bot
echo.
echo [4/4] Yangilangan bot ishga tushmoqda...
echo ======================================================
call npm start
pause
