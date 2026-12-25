@echo off
chcp 65001 >nul
title Kamol Aka AI - Python 3.12 o'rnatish
echo ======================================================
echo    PYTHON 3.12 + FASTER-WHISPER O'RNATILMOQDA
echo ======================================================
echo.
winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
    echo.
    echo winget ishlamadi. Python 3.12 ni qo'lda yuklab oling: https://www.python.org/downloads/release/python-3120/
    echo O'rnatishda "Add python.exe to PATH" katagini ALBATTA belgilang!
    pause
    exit /b 1
)
echo.
echo Python o'rnatildi. Endi yangi CMD oynasi ochib quyidagini bajaring:
echo     cd %~dp0
echo     npm start
echo (faster-whisper kutubxonasini bot o'zi 1 marta o'rnatadi)
pause
