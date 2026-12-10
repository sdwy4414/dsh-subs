@echo off
setlocal
set PY=H:\ds\Aurabot\pyenv\Scripts\python.exe
set SCRIPT=H:\ds\dsh-subs\scripts\audit.py
set PYTHONIOENCODING=utf-8
if "%~1"=="" (
  echo Drag a video file onto this icon, or paste its path below.
  echo.
  set /p TARGET=Video path: 
) else (
  set TARGET=%~1
)
"%PY%" "%SCRIPT%" "%TARGET%"
echo.
echo Done. Press any key to close.
pause >nul
