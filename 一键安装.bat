@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"
set "NO_PAUSE=0"
set "PS_ARGS="

:parse_args
if "%~1"=="" goto run_install
if /I "%~1"=="--no-pause" (
  set "NO_PAUSE=1"
) else (
  set "PS_ARGS=!PS_ARGS! %1"
)
shift
goto parse_args

:run_install
if exist "%SCRIPT_DIR%\scripts\install.ps1" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\scripts\install.ps1" -SourceDir "%SCRIPT_DIR%" %PS_ARGS%
) else (
  echo [Git Tree Vision] 未在当前目录找到 scripts\install.ps1，正在在线拉取安装脚本...
  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& { $ErrorActionPreference='Stop'; irm 'https://raw.githubusercontent.com/elninawitch-boop/Git-tree-vision/main/scripts/install.ps1' | iex }"
)

set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] 安装未能完成（退出码：%EXIT_CODE%），请检查上方报错信息。
)

if "%NO_PAUSE%"=="0" (
  echo.
  pause
)
exit /b %EXIT_CODE%
