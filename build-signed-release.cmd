@REM Copyright 2026 Wisp Studios
@REM SPDX-License-Identifier: Apache-2.0

@echo off
setlocal EnableExtensions

pushd "%~dp0"
if errorlevel 1 (
  echo ERROR: Unable to enter the Fable Launcher project directory.
  endlocal
  exit /b 1
)

if not defined FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH (
  echo ERROR: FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH is not set.
  goto :missing_signing
)
if not exist "%FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH%" (
  echo ERROR: The configured public key file does not exist.
  goto :missing_signing
)
if not defined TAURI_SIGNING_PRIVATE_KEY (
  echo ERROR: TAURI_SIGNING_PRIVATE_KEY is not set.
  goto :missing_signing
)
node scripts\sync-app-version.mjs
if errorlevel 1 (
  echo ERROR: Authoritative application version synchronization failed.
  goto :failed
)
node scripts\sync-app-version.mjs --check
if errorlevel 1 (
  echo ERROR: Application version metadata is inconsistent.
  goto :failed
)
for /f "usebackq delims=" %%V in (`node scripts\extract-app-version.mjs version`) do set "RELEASE_VERSION=%%V"
for /f "usebackq delims=" %%B in (`node scripts\extract-app-version.mjs beta`) do set "RELEASE_BETA=%%B"
if not defined RELEASE_VERSION (
  echo ERROR: Unable to read the application version from src\config\appVersion.ts.
  goto :failed
)
if /I "%RELEASE_BETA%"=="true" (
  set "RELEASE_CHANNEL=beta"
  set "INNO_BUILD_TYPE=Beta"
  set "INNO_INSTALLER_BASE=FableLauncher-%RELEASE_VERSION%-Beta"
) else if /I "%RELEASE_BETA%"=="false" (
  set "RELEASE_CHANNEL=stable"
  set "INNO_BUILD_TYPE=Stable"
  set "INNO_INSTALLER_BASE=FableLauncher-%RELEASE_VERSION%"
) else (
  echo ERROR: Unable to read the Beta status from src\config\appVersion.ts.
  goto :failed
)

set "OUTPUT_DIR=%~dp0release\%RELEASE_VERSION%"
set "STAGING_DIR=%~dp0artifacts\release-%RELEASE_VERSION%"
set "BUNDLE_DIR=%~dp0src-tauri\target\release\bundle\nsis"
set "INNO_TARGET_DIR=%~dp0src-tauri\target-inno"
set "INNO_BINARY_DIR=%INNO_TARGET_DIR%\release"
set "INNO_SCRIPT=%~dp0installer\FableLauncher-Inno.iss"
set "INNO_OUTPUT_DIR=%STAGING_DIR%\inno"
set "INNO_INSTALLER=%INNO_INSTALLER_BASE%.exe"
set "INSTALLER=Fable Launcher_%RELEASE_VERSION%_x64-setup.exe"
set "SIGNATURE=Fable Launcher_%RELEASE_VERSION%_x64-setup.exe.sig"

if exist "%STAGING_DIR%" (
  echo ERROR: Release staging directory already exists. Inspect it before retrying.
  goto :failed
)
if exist "%OUTPUT_DIR%\%INSTALLER%" (
  echo ERROR: The release installer already exists. Refusing to overwrite it.
  goto :failed
)
if exist "%OUTPUT_DIR%\%SIGNATURE%" (
  echo ERROR: The release signature already exists. Refusing to overwrite it.
  goto :failed
)
if exist "%BUNDLE_DIR%\%INSTALLER%" (
  echo ERROR: A prior NSIS installer exists. Move it out of the bundle directory before retrying.
  goto :failed
)
if exist "%BUNDLE_DIR%\%SIGNATURE%" (
  echo ERROR: A prior NSIS signature exists. Move it out of the bundle directory before retrying.
  goto :failed
)
if not exist "%INNO_SCRIPT%" (
  echo ERROR: Inno Setup script is missing: "%INNO_SCRIPT%".
  goto :failed
)

set "ISCC="
if exist "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if not defined ISCC if exist "%ProgramFiles%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles%\Inno Setup 6\ISCC.exe"
if not defined ISCC (
  echo ERROR: Inno Setup 6 is required. Install ISCC.exe before running this release build.
  goto :failed
)

set "FABLE_TAURI_UPDATER_ENABLED=1"
call npm run tauri build -- --bundles nsis --features custom-protocol
if errorlevel 1 (
  echo ERROR: Signed NSIS build failed. No unsigned fallback will be produced.
  goto :failed
)

if not exist "%BUNDLE_DIR%\%INSTALLER%" (
  echo ERROR: Tauri did not produce the expected version %RELEASE_VERSION% NSIS installer.
  goto :failed
)
if not exist "%BUNDLE_DIR%\%SIGNATURE%" (
  echo ERROR: Tauri did not produce the matching updater signature.
  goto :failed
)
for %%F in ("%BUNDLE_DIR%\%INSTALLER%" "%BUNDLE_DIR%\%SIGNATURE%") do (
  if %%~zF EQU 0 (
    echo ERROR: A generated release artifact is empty.
    goto :failed
  )
)

if not exist "%OUTPUT_DIR%" mkdir "%OUTPUT_DIR%"
if errorlevel 1 (
  echo ERROR: Unable to create the release output directory.
  goto :failed
)
mkdir "%STAGING_DIR%"
if errorlevel 1 (
  echo ERROR: Unable to create a clean release staging directory.
  goto :failed
)

copy /b "%BUNDLE_DIR%\%INSTALLER%" "%STAGING_DIR%\%INSTALLER%" >nul
if errorlevel 1 (
  echo ERROR: Unable to stage the generated installer.
  goto :failed
)
copy /b "%BUNDLE_DIR%\%SIGNATURE%" "%STAGING_DIR%\%SIGNATURE%" >nul
if errorlevel 1 (
  echo ERROR: Unable to stage the generated signature.
  goto :failed
)
fc /b "%BUNDLE_DIR%\%INSTALLER%" "%STAGING_DIR%\%INSTALLER%" >nul
if errorlevel 1 (
  echo ERROR: The staged installer does not match the generated installer.
  goto :failed
)
fc /b "%BUNDLE_DIR%\%SIGNATURE%" "%STAGING_DIR%\%SIGNATURE%" >nul
if errorlevel 1 (
  echo ERROR: The staged signature does not match the generated signature.
  goto :failed
)

if exist "%OUTPUT_DIR%\%INNO_INSTALLER%" (
  echo ERROR: The Inno Setup installer already exists. Refusing to overwrite it.
  goto :failed
)
if exist "%INNO_OUTPUT_DIR%\%INNO_INSTALLER%" (
  echo ERROR: A staged Inno Setup installer already exists. Inspect it before retrying.
  goto :failed
)

echo Building isolated Inno launcher binaries with the Tauri updater disabled...
set "CARGO_TARGET_DIR=%INNO_TARGET_DIR%"
set "FABLE_TAURI_UPDATER_ENABLED=0"
cargo build --manifest-path "%~dp0src-tauri\Cargo.toml" --release --features custom-protocol --bin fable-launcher
if errorlevel 1 (
  echo ERROR: Inno launcher binary build failed.
  goto :failed
)
cargo build --manifest-path "%~dp0src-tauri\Cargo.toml" --release --bin fable-launcher-updater
if errorlevel 1 (
  echo ERROR: Inno installer helper build failed.
  goto :failed
)
if not exist "%INNO_BINARY_DIR%\fable-launcher.exe" (
  echo ERROR: The updater-disabled Inno launcher binary was not produced.
  goto :failed
)
if not exist "%INNO_BINARY_DIR%\fable-launcher-updater.exe" (
  echo ERROR: The Inno installer helper binary was not produced.
  goto :failed
)
if not exist "%INNO_BINARY_DIR%\resources" mkdir "%INNO_BINARY_DIR%\resources"
copy /b "%~dp0src-tauri\icons\icon.ico" "%INNO_BINARY_DIR%\resources\icon.ico" >nul
if errorlevel 1 (
  echo ERROR: Unable to stage the isolated Inno installer icon.
  goto :failed
)
set "FABLE_INNO_APP_DIR=%INNO_BINARY_DIR%"
set "CARGO_TARGET_DIR="
set "FABLE_TAURI_UPDATER_ENABLED=1"
if not exist "%INNO_OUTPUT_DIR%" mkdir "%INNO_OUTPUT_DIR%"
if errorlevel 1 (
  echo ERROR: Unable to create the Inno Setup staging directory.
  goto :failed
)
set "FABLE_PROJECT_ROOT=%~dp0"
"%ISCC%" /Qp /DAppVersion=%RELEASE_VERSION% /DAppChannel=%RELEASE_CHANNEL% /DAppBuildType=%INNO_BUILD_TYPE% /DAppInstallerBaseFilename=%INNO_INSTALLER_BASE% /O"%INNO_OUTPUT_DIR%" "%INNO_SCRIPT%"
if errorlevel 1 (
  echo ERROR: Inno Setup compilation failed.
  goto :failed
)
if not exist "%INNO_OUTPUT_DIR%\%INNO_INSTALLER%" (
  echo ERROR: Inno Setup did not produce the expected installer.
  goto :failed
)
if not exist "%INNO_BINARY_DIR%\fable-launcher-updater.exe" (
  echo ERROR: Inno installer inputs are incomplete: standalone updater binary is missing.
  goto :failed
)
if exist "%INNO_OUTPUT_DIR%\%INNO_INSTALLER%.sig" (
  echo ERROR: The manual Inno installer must not be treated as a Tauri updater artifact.
  goto :failed
)
for %%F in ("%INNO_OUTPUT_DIR%\%INNO_INSTALLER%") do if %%~zF EQU 0 (
  echo ERROR: The generated Inno Setup installer is empty.
  goto :failed
)
set "FABLE_RELEASE_INSTALLER=%INNO_OUTPUT_DIR%\%INNO_INSTALLER%"
set "INNO_INSTALLER_SHA256="
for /f %%H in ('powershell -NoProfile -NonInteractive -Command "(Get-FileHash -LiteralPath $env:FABLE_RELEASE_INSTALLER -Algorithm SHA256).Hash"') do set "INNO_INSTALLER_SHA256=%%H"
for %%F in ("%INNO_OUTPUT_DIR%\%INNO_INSTALLER%") do set "INNO_INSTALLER_SIZE=%%~zF"
set "FABLE_RELEASE_INSTALLER="
if not defined INNO_INSTALLER_SHA256 (
  echo ERROR: Unable to compute the Inno installer SHA-256 digest.
  goto :failed
)
move "%STAGING_DIR%\%INSTALLER%" "%OUTPUT_DIR%\%INSTALLER%" >nul
if errorlevel 1 (
  echo ERROR: Unable to move the verified installer into the release directory.
  goto :failed
)
move "%STAGING_DIR%\%SIGNATURE%" "%OUTPUT_DIR%\%SIGNATURE%" >nul
if errorlevel 1 (
  echo ERROR: Unable to move the verified signature into the release directory.
  goto :failed
)
move "%INNO_OUTPUT_DIR%\%INNO_INSTALLER%" "%OUTPUT_DIR%\%INNO_INSTALLER%" >nul
if errorlevel 1 (
  echo ERROR: Unable to move the verified Inno Setup installer into the release directory.
  goto :failed
)
rmdir "%STAGING_DIR%" >nul 2>nul

echo Fable Launcher %RELEASE_CHANNEL% %RELEASE_VERSION% artifacts:
for %%F in ("%OUTPUT_DIR%\%INSTALLER%" "%OUTPUT_DIR%\%SIGNATURE%" "%OUTPUT_DIR%\%INNO_INSTALLER%") do echo %%~nxF - %%~zF bytes
echo Inno installer SHA-256: %INNO_INSTALLER_SHA256% (%INNO_INSTALLER_SIZE% bytes)
popd
endlocal
exit /b 0

:missing_signing
echo Configure the public-key path and private signing key in this PowerShell session.
echo Required variables: FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH and TAURI_SIGNING_PRIVATE_KEY.
echo Set TAURI_SIGNING_PRIVATE_KEY_PASSWORD only if the private key has a passphrase.
echo Then run .\build-signed-release.cmd from that same session. Secret values are never displayed.
goto :failed

:failed
popd
endlocal
exit /b 1
