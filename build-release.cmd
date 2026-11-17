@REM Copyright 2026 Wisp Studios
@REM SPDX-License-Identifier: Apache-2.0

@echo off
setlocal EnableExtensions DisableDelayedExpansion

pushd "%~dp0" >nul 2>&1
if errorlevel 1 (
  echo ERROR: Unable to enter the Fable Launcher project directory.
  pause
  endlocal & exit /b 1
)

where.exe node >nul 2>&1
if errorlevel 1 (
  echo ERROR: Node.js is required to build Fable Launcher releases.
  popd
  pause
  endlocal & exit /b 1
)

node scripts\interactive-release-builder.mjs
set "RELEASE_EXIT_CODE=%ERRORLEVEL%"
popd
if not "%RELEASE_EXIT_CODE%"=="0" echo Release builder failed with exit code %RELEASE_EXIT_CODE%.
echo(
pause
endlocal & exit /b %RELEASE_EXIT_CODE%
