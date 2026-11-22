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

set "RUSTUP_TOOLCHAIN=1.100.0"
set "RUSTC_VERSION="
for /f "tokens=1,2" %%A in ('rustc --version 2^>nul') do if /I "%%A"=="rustc" set "RUSTC_VERSION=%%B"
if not "%RUSTC_VERSION%"=="1.100.0" (
  echo ERROR: Rust 1.100.0 is required for release builds. Found rustc %RUSTC_VERSION%.
  popd
  pause
  endlocal & exit /b 1
)
set "CARGO_VERSION="
for /f "tokens=1,2" %%A in ('cargo --version 2^>nul') do if /I "%%A"=="cargo" set "CARGO_VERSION=%%B"
if not "%CARGO_VERSION%"=="1.100.0" (
  echo ERROR: Cargo 1.100.0 is required for release builds. Found cargo %CARGO_VERSION%.
  popd
  pause
  endlocal & exit /b 1
)
echo [toolchain] rustc %RUSTC_VERSION%
echo [toolchain] cargo %CARGO_VERSION%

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
