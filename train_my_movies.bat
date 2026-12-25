@echo off
chcp 65001 >nul
title Kamol Aka AI - Noutbukdagi O'zbek Kinolarini O'qitish
echo ============================================================
echo    NOUTBUKDAGI O'ZBEK KINOLARINI "KAMOL AKA AI" GA O'QITISH
echo ============================================================
echo.
echo [1-QADAM] 'training\raw_media' papkasidagi kinolar kesilib matnlashtirilmoqda...
call npm run train:dataset
if errorlevel 1 (
    echo Xatolik yuz berdi!
    pause
    exit /b 1
)

echo.
echo [2-QADAM] Kinolar bazasi yopiq bulutga yuklanib, Kaggle T4 GPU'da o'qitilmoqda...
call npm run train:movies
echo.
pause
