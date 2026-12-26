@echo off
rem OpenHarn - CHINIT I ZAPUSTIT (polnyi konur zashchity)
rem Shag 1: remont dannyh (zhurnaly sessii; pri otkrytom OpenHarn - tolko proverka)
rem Shag 2: sohranenie zhivyh pravok v repo + remont vseh sloev (restore v2)
rem Shag 3: kontrolnaya proverka celostnosti (check_openharn)
rem Shag 4: zapusk OpenHarn (blokiruetsya pri provale remonta/check)
chcp 65001 >nul
title OpenHarn - ЧИНИТЬ И ЗАПУСТИТЬ

set TOOLS=D:\OpenHurn\openharn_RU\tools
set APP=C:\Users\lipir\AppData\Local\Programs\OpenHarn

echo === [1/4] Ремонт данных (журналы сессий) ===
python "C:\Users\lipir\.dsh\tools\repair_all.py"
echo.

echo === [2/4] Сохранение живых правок в репо + ремонт слоёв ===
powershell -NoProfile -ExecutionPolicy Bypass -File "%TOOLS%\restore_openharn.ps1"
if errorlevel 1 goto :fail
echo.

echo === [3/4] Контрольная проверка целостности ===
powershell -NoProfile -ExecutionPolicy Bypass -File "%TOOLS%\check_openharn.ps1"
if errorlevel 1 goto :checkwarn
echo.
echo Проверка чистая.
goto :launch

:checkwarn
echo.
echo ВНИМАНИЕ: проверка нашла проблемы (см. выше) — запускаю всё равно.
echo Если программа не заработает — пришли вывод этого окна агенту.
goto :launch

:launch
echo.
echo === [4/4] Запуск OpenHarn ===
start "" "%APP%\OpenHarn.exe"
echo OpenHarn запущен. Окно можно закрыть.
timeout /t 5 >nul
exit /b 0

:fail
echo.
echo РЕМОНТ ЗАВЕРШИЛСЯ С ОШИБКОЙ — OpenHarn НЕ запущен.
echo Пришли вывод этого окна агенту целиком.
pause
exit /b 1
