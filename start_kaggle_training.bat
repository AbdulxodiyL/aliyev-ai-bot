@echo off
chcp 65001 >nul
title Kaggle GPU - Uzbek Whisper AI O'qitishni Boshlash
echo ======================================================
echo    KAGGLE T4 GPU BULUTIDA O'QITISHNI ISHGA TUSHIRISH
echo ======================================================
echo.
node training\kaggle_auto_launcher.js push
echo.
pause
