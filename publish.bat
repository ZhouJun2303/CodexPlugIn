@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if /i "%~1"=="--help" goto :help
if /i "%~1"=="-h" goto :help
if "%~1"=="/?" goto :help
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\publish-menu.ps1" %*
set "ERR=%ERRORLEVEL%"
if "%~1"=="" (
  echo.
  pause
)
exit /b %ERR%

:help
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\publish-menu.ps1" help
exit /b %ERRORLEVEL%
