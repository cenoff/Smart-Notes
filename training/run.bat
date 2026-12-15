@echo off
rem Windows: double-click, or  run.bat --steps 40  for a quick check.
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (set PYBIN=py -3) else (set PYBIN=python)
%PYBIN% setup_env.py
if errorlevel 1 goto fail
.venv\Scripts\python.exe run.py %*
if errorlevel 1 goto fail
echo.
echo Готово. Файлы в папке out\
pause
exit /b 0
:fail
echo.
echo Что-то пошло не так. Сделай скриншот этого окна и пришли мне.
pause
exit /b 1
