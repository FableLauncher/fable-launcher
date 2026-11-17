@REM Copyright 2026 Wisp Studios
@REM SPDX-License-Identifier: Apache-2.0

@echo off
setlocal EnableExtensions DisableDelayedExpansion

if /I not "%OS%"=="Windows_NT" (
  echo ERROR: This installer builder requires Windows CMD.
  exit /b 1
)

set "SCRIPT_DIR=%~dp0"
pushd "%SCRIPT_DIR%" >nul 2>&1 || (
  echo ERROR: Unable to access the Fable Launcher project directory.
  exit /b 1
)

if not "%~3"=="" goto :invalid_arguments
set "LOCAL_MODE="
call :parse_argument "%~1" || goto :invalid_arguments
call :parse_argument "%~2" || goto :invalid_arguments

call :require_tool node "Node.js" || exit /b 1
call :require_tool npm "npm" || exit /b 1
call :require_tool cargo "Rust/Cargo" || exit /b 1
call :require_tool powershell "Windows PowerShell" || exit /b 1
call :require_file "src\config\appVersion.ts" "application version source" || exit /b 1
call :require_file "scripts\sync-app-version.mjs" "version synchronization helper" || exit /b 1
call :require_file "scripts\extract-app-version.mjs" "version extraction helper" || exit /b 1
call :require_file "package.json" "frontend package manifest" || exit /b 1
call :require_file "index.html" "frontend entry point" || exit /b 1
call :require_file "src-tauri\Cargo.toml" "Cargo manifest" || exit /b 1
call :require_file "src-tauri\tauri.conf.json" "Tauri config" || exit /b 1
call :require_file "src-tauri\icons\icon.ico" "application installer icon" || exit /b 1
call :require_file "src-tauri\src\bin\fable-launcher-updater.rs" "retained installer helper source" || exit /b 1
call :require_file "installer\FableLauncher-Inno.iss" "Inno Setup script" || exit /b 1

node "%SCRIPT_DIR%scripts\sync-app-version.mjs" || exit /b 1
node "%SCRIPT_DIR%scripts\sync-app-version.mjs" --check || exit /b 1
for /f "usebackq delims=" %%V in (`node "%SCRIPT_DIR%scripts\extract-app-version.mjs" version`) do set "APP_VERSION=%%V"
for /f "usebackq delims=" %%B in (`node "%SCRIPT_DIR%scripts\extract-app-version.mjs" beta`) do set "APP_BETA=%%B"
if errorlevel 1 (
  echo ERROR: Unable to read the application version and channel.
  exit /b 1
)
if not defined APP_VERSION (
  echo ERROR: Application version is missing.
  exit /b 1
)
if /I "%APP_BETA%"=="true" (
  set "APP_CHANNEL=beta"
  set "APP_BUILD_TYPE=Beta"
  set "INNO_FILE_BASE=FableLauncher-%APP_VERSION%-Beta"
) else if /I "%APP_BETA%"=="false" (
  set "APP_CHANNEL=stable"
  set "APP_BUILD_TYPE=Stable"
  set "INNO_FILE_BASE=FableLauncher-%APP_VERSION%"
) else (
  echo ERROR: APP_VERSION.beta must be true or false.
  exit /b 1
)
node "%SCRIPT_DIR%scripts\extract-app-version.mjs" validate-version "%APP_VERSION%" >nul || exit /b 1

set "OUTPUT_DIR=%SCRIPT_DIR%release\%APP_VERSION% %APP_BUILD_TYPE%"
if defined FABLE_INNO_RELEASE_OUTPUT_DIR call :resolve_release_output_dir
if errorlevel 1 exit /b 1
set "STAGING_DIR=%SCRIPT_DIR%artifacts\inno-installer-%APP_VERSION%-%APP_BUILD_TYPE%-%RANDOM%-%RANDOM%"
set "INNO_OUTPUT_DIR=%STAGING_DIR%\release"
set "INNO_FILE=%INNO_FILE_BASE%.exe"
set "STAGED_INSTALLER=%INNO_OUTPUT_DIR%\%INNO_FILE%"
set "FINAL_INSTALLER=%OUTPUT_DIR%\%INNO_FILE%"

if exist "%OUTPUT_DIR%" (
  echo ERROR: Output directory already exists; inspect it before building: "%OUTPUT_DIR%".
  exit /b 1
)
call :ensure_iscc || exit /b 1
if exist "%STAGING_DIR%" (
  echo ERROR: Unique staging path already exists; refusing to remove it: "%STAGING_DIR%".
  exit /b 1
)
mkdir "%STAGING_DIR%" >nul 2>&1 || (
  echo ERROR: Unable to create installer staging directory.
  exit /b 1
)
mkdir "%INNO_OUTPUT_DIR%" >nul 2>&1 || goto :abort_staging

set "FABLE_TAURI_UPDATER_ENABLED=0"
echo [installer] Version: %APP_VERSION%
echo [installer] Channel: %APP_CHANNEL%
echo [installer] Building the standalone Inno installer.

call :build_frontend || goto :abort_staging
call :build_rust || goto :abort_staging
call :compile_inno || goto :abort_staging
call :verify_installer || goto :abort_staging

mkdir "%OUTPUT_DIR%" >nul 2>&1 || goto :abort_staging
move "%STAGED_INSTALLER%" "%FINAL_INSTALLER%" >nul
if errorlevel 1 (
  rmdir "%OUTPUT_DIR%" >nul 2>&1
  goto :abort_staging
)
if exist "%STAGING_DIR%" rmdir /s /q "%STAGING_DIR%" >nul 2>&1
echo [installer] Inno installer built successfully: "%FINAL_INSTALLER%"
set "FABLE_RELEASE_INSTALLER=%FINAL_INSTALLER%"
set "FABLE_RELEASE_SHA_PATH=%FINAL_INSTALLER%.sha256"
for /f %%H in ('powershell -NoProfile -NonInteractive -Command "(Get-FileHash -LiteralPath $env:FABLE_RELEASE_INSTALLER -Algorithm SHA256).Hash"') do set "INSTALLER_SHA256=%%H"
if not defined INSTALLER_SHA256 goto :abort_staging
powershell -NoProfile -NonInteractive -Command "$hash = (Get-FileHash -LiteralPath $env:FABLE_RELEASE_INSTALLER -Algorithm SHA256).Hash.ToLowerInvariant(); [IO.File]::WriteAllText($env:FABLE_RELEASE_SHA_PATH, ($hash + '  ' + [IO.Path]::GetFileName($env:FABLE_RELEASE_INSTALLER) + [Environment]::NewLine), [Text.Encoding]::ASCII)"
if errorlevel 1 goto :abort_staging
if not exist "%FABLE_RELEASE_SHA_PATH%" goto :abort_staging
for %%F in ("%FINAL_INSTALLER%") do set "INSTALLER_SIZE=%%~zF"
set "FABLE_RELEASE_INSTALLER="
set "FABLE_RELEASE_SHA_PATH="
echo [installer] SHA-256: %INSTALLER_SHA256%
echo [installer] Size: %INSTALLER_SIZE% bytes
popd
exit /b 0

:invalid_arguments
echo ERROR: Invalid or conflicting arguments.
call :usage
exit /b 1

:parse_argument
if "%~1"=="" exit /b 0
if /I "%~1"=="/LOCAL" goto :parse_local
if /I "%~1"=="/UNSIGNED" goto :parse_local
exit /b 1

:parse_local
if defined LOCAL_MODE exit /b 1
set "LOCAL_MODE=1"
exit /b 0

:usage
echo Fable Launcher Inno Installer Builder
echo.
echo Usage: build-inno-release.cmd [/LOCAL]
echo.
echo This builds only the standalone Inno installer; existing output is never overwritten.
exit /b 0

:require_tool
where.exe %~1 >nul 2>&1 || (
  echo ERROR: Required tool is missing: %~2.
  exit /b 1
)
exit /b 0

:require_file
if not exist "%SCRIPT_DIR%%~1" (
  echo ERROR: Required file is missing: "%SCRIPT_DIR%%~1".
  exit /b 1
)
exit /b 0

:ensure_iscc
set "ISCC_SELECTED_PATH="
if defined ISCC_PATH set "ISCC_SELECTED_PATH=%ISCC_PATH%"
if not defined ISCC_SELECTED_PATH if defined ISCC set "ISCC_SELECTED_PATH=%ISCC%"
if not defined ISCC_SELECTED_PATH for /f "delims=" %%I in ('where.exe ISCC.exe 2^>nul') do if not defined ISCC_SELECTED_PATH set "ISCC_SELECTED_PATH=%%~fI"
if not defined ISCC_SELECTED_PATH if exist "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" set "ISCC_SELECTED_PATH=C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
if not defined ISCC_SELECTED_PATH if exist "C:\Program Files\Inno Setup 6\ISCC.exe" set "ISCC_SELECTED_PATH=C:\Program Files\Inno Setup 6\ISCC.exe"
if not defined ISCC_SELECTED_PATH (
  echo ERROR: Inno Setup 6 compiler ISCC.exe was not found.
  exit /b 1
)
set "FABLE_ISCC_VALIDATION_PATH=%ISCC_SELECTED_PATH%"
powershell -NoProfile -NonInteractive -Command "if (-not (Test-Path -LiteralPath $env:FABLE_ISCC_VALIDATION_PATH -PathType Leaf) -or [IO.Path]::GetExtension($env:FABLE_ISCC_VALIDATION_PATH) -ine '.exe') { exit 1 }"
if errorlevel 1 (
  echo ERROR: The selected ISCC.exe path is invalid.
  exit /b 1
)
for %%I in ("%ISCC_SELECTED_PATH%") do set "ISCC_PATH=%%~fI"
echo [installer] Inno Setup compiler: "%ISCC_PATH%"
exit /b 0

:build_frontend
echo [installer] Step 1/3: Frontend build
call npm run build
if errorlevel 1 exit /b 1
exit /b 0

:build_rust
echo [installer] Step 2/3: Launcher and retained helper
cargo build --manifest-path "%SCRIPT_DIR%src-tauri\Cargo.toml" --release --features custom-protocol --bin fable-launcher || exit /b 1
cargo build --manifest-path "%SCRIPT_DIR%src-tauri\Cargo.toml" --release --bin fable-launcher-updater || exit /b 1
if not exist "%SCRIPT_DIR%src-tauri\target\release\fable-launcher.exe" exit /b 1
if not exist "%SCRIPT_DIR%src-tauri\target\release\fable-launcher-updater.exe" exit /b 1
if not exist "%SCRIPT_DIR%src-tauri\target\release\resources" mkdir "%SCRIPT_DIR%src-tauri\target\release\resources"
copy /b "%SCRIPT_DIR%src-tauri\icons\icon.ico" "%SCRIPT_DIR%src-tauri\target\release\resources\icon.ico" >nul
if errorlevel 1 exit /b 1
exit /b 0

:compile_inno
echo [installer] Step 3/3: Inno Setup compilation
set "FABLE_INNO_APP_DIR=%SCRIPT_DIR%src-tauri\target\release"
"%ISCC_PATH%" /Qp /DAppVersion=%APP_VERSION% /DAppChannel=%APP_CHANNEL% /DAppBuildType=%APP_BUILD_TYPE% /DAppInstallerBaseFilename=%INNO_FILE_BASE% /O"%INNO_OUTPUT_DIR%" "%SCRIPT_DIR%installer\FableLauncher-Inno.iss"
set "ISCC_EXIT=%ERRORLEVEL%"
set "FABLE_INNO_APP_DIR="
if not "%ISCC_EXIT%"=="0" exit /b 1
if not exist "%STAGED_INSTALLER%" exit /b 1
exit /b 0

:verify_installer
set "FABLE_RELEASE_PE_PATH=%STAGED_INSTALLER%"
powershell -NoProfile -NonInteractive -Command "$bytes = [IO.File]::ReadAllBytes($env:FABLE_RELEASE_PE_PATH); if ($bytes.Length -lt 64 -or $bytes.Length -gt 536870912 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) { exit 1 }; $offset = [BitConverter]::ToInt32($bytes, 0x3C); if ($offset -lt 0 -or $offset + 26 -gt $bytes.Length -or [BitConverter]::ToUInt32($bytes, $offset) -ne 0x00004550) { exit 1 }; $machine = [BitConverter]::ToUInt16($bytes, $offset + 4); $magic = [BitConverter]::ToUInt16($bytes, $offset + 24); if (-not (($machine -eq 0x014C -and $magic -eq 0x010B) -or ($machine -eq 0x8664 -and $magic -eq 0x020B))) { exit 1 }"
set "FABLE_RELEASE_PE_PATH="
if errorlevel 1 (
  echo ERROR: The Inno installer is not a valid Windows PE executable.
  exit /b 1
)
exit /b 0

:abort_staging
if exist "%STAGING_DIR%" rmdir /s /q "%STAGING_DIR%" >nul 2>&1
if exist "%OUTPUT_DIR%" if not exist "%FINAL_INSTALLER%" rmdir "%OUTPUT_DIR%" >nul 2>&1
popd
exit /b 1

:resolve_release_output_dir
set "FABLE_INNO_RELEASE_ROOT=%SCRIPT_DIR%release"
powershell -NoProfile -NonInteractive -Command "$root = [IO.Path]::GetFullPath($env:FABLE_INNO_RELEASE_ROOT).TrimEnd('\') + '\'; $target = [IO.Path]::GetFullPath($env:FABLE_INNO_RELEASE_OUTPUT_DIR); if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { exit 1 }"
if errorlevel 1 (
  echo ERROR: FABLE_INNO_RELEASE_OUTPUT_DIR must remain inside the release directory.
  exit /b 1
)
for %%D in ("%FABLE_INNO_RELEASE_OUTPUT_DIR%") do set "OUTPUT_DIR=%%~fD"
exit /b 0
