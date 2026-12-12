@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0apply-dsh-connector.ps1" -LaunchDsh
if errorlevel 1 (
  echo.
  echo Repair failed. Press any key to close...
  pause >nul
)
