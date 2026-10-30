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
if not defined FABLE_INNO_MANIFEST_KEY_ID (
  echo ERROR: FABLE_INNO_MANIFEST_KEY_ID is not set.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_MANIFEST_SIGNATURE (
  echo ERROR: FABLE_INNO_MANIFEST_SIGNATURE is not set.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_RELEASE_SEQUENCE (
  echo ERROR: FABLE_INNO_RELEASE_SEQUENCE is not set.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_ISSUED_AT (
  echo ERROR: FABLE_INNO_ISSUED_AT is not set.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_EXPIRES_AT (
  echo ERROR: FABLE_INNO_EXPIRES_AT is not set.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_PACKAGE_BASE_URL (
  echo ERROR: FABLE_INNO_PACKAGE_BASE_URL is not set.
  goto :missing_inno_signing
)

powershell -NoProfile -NonInteractive -Command "$source = Get-Content -Raw 'src/config/appVersion.ts'; if ($source -notmatch '(?m)^\s*version:\s*\x220\.1\.10\x22,?\s*$' -or $source -notmatch '(?m)^\s*beta:\s*true\s*,?\s*$') { exit 1 }"
if errorlevel 1 (
  echo ERROR: src\config\appVersion.ts must select version 0.1.10.
  goto :failed
)
for /f "delims=" %%V in ('powershell -NoProfile -NonInteractive -Command "$source = Get-Content -Raw ''src/config/appVersion.ts''; if ($source -match ''version:\s*\x22([^\x22]+)\x22'') { $Matches[1] }"') do set "RELEASE_VERSION=%%V"
if not defined RELEASE_VERSION (
  echo ERROR: Unable to read the application version from src\config\appVersion.ts.
  goto :failed
)

set "OUTPUT_DIR=%~dp0release\%RELEASE_VERSION%"
set "STAGING_DIR=%OUTPUT_DIR%\.staging"
set "BUNDLE_DIR=%~dp0src-tauri\target\release\bundle\nsis"
set "INNO_SCRIPT=%~dp0installer\FableLauncher-Inno.iss"
set "INNO_OUTPUT_DIR=%OUTPUT_DIR%\.staging"
set "INNO_INSTALLER=FableLauncher-%RELEASE_VERSION%-windows-x86_64-inno-setup.exe"
set "INNO_MANIFEST=FableLauncher-Inno-update.json"
set "INSTALLER=Fable Launcher_0.1.10_x64-setup.exe"
set "SIGNATURE=Fable Launcher_0.1.10_x64-setup.exe.sig"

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
if exist "%OUTPUT_DIR%\%INNO_MANIFEST%" (
  echo ERROR: The Inno update manifest already exists. Refusing to overwrite it.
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
  echo ERROR: Inno Setup script is missing: %INNO_SCRIPT%
  goto :failed
)

set "ISCC="
if exist "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if not defined ISCC if exist "%ProgramFiles%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles%\Inno Setup 6\ISCC.exe"
if not defined ISCC (
  echo ERROR: Inno Setup 6 is required. Install ISCC.exe before running this release build.
  goto :failed
)

echo Building the inert standalone updater binary...
cargo build --manifest-path "%~dp0src-tauri\Cargo.toml" --bin fable-launcher-updater --release
if errorlevel 1 (
  echo ERROR: Standalone updater binary build failed.
  goto :failed
)
echo Building the Inno release-artifact packager...
cargo build --manifest-path "%~dp0src-tauri\Cargo.toml" --bin fable-inno-package --release
if errorlevel 1 (
  echo ERROR: Inno release-artifact packager build failed.
  goto :failed
)
if not exist "%~dp0src-tauri\target\release\fable-launcher-updater.exe" (
  echo ERROR: Standalone updater binary was not produced.
  goto :failed
)
for %%F in ("%~dp0src-tauri\target\release\fable-launcher-updater.exe") do if %%~zF EQU 0 (
  echo ERROR: Standalone updater binary is empty.
  goto :failed
)

set "FABLE_TAURI_UPDATER_ENABLED=1"
call npm run tauri build -- --bundles nsis
if errorlevel 1 (
  echo ERROR: Signed NSIS build failed. No unsigned fallback will be produced.
  goto :failed
)

if not exist "%BUNDLE_DIR%\%INSTALLER%" (
  echo ERROR: Tauri did not produce the expected version 0.1.10 NSIS installer.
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
if not exist "%INNO_OUTPUT_DIR%" mkdir "%INNO_OUTPUT_DIR%"
if errorlevel 1 (
  echo ERROR: Unable to create the Inno Setup staging directory.
  goto :failed
)
set "FABLE_PROJECT_ROOT=%~dp0"
set "FABLE_INNO_PACKAGE_CHANNEL=beta"
"%ISCC%" /Qp /DAppVersion=%RELEASE_VERSION% /DAppChannel=%FABLE_INNO_PACKAGE_CHANNEL% /O"%INNO_OUTPUT_DIR%" "%INNO_SCRIPT%"
if errorlevel 1 (
  echo ERROR: Inno Setup compilation failed.
  goto :failed
)
if not exist "%INNO_OUTPUT_DIR%\%INNO_INSTALLER%" (
  echo ERROR: Inno Setup did not produce the expected installer.
  goto :failed
)
if not exist "%~dp0src-tauri\target\release\fable-launcher-updater.exe" (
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
if not defined FABLE_INNO_SIGNTOOL_PATH (
  echo ERROR: FABLE_INNO_SIGNTOOL_PATH is required to sign the final Inno installer.
  goto :missing_inno_signing
)
if not exist "%FABLE_INNO_SIGNTOOL_PATH%" (
  echo ERROR: The configured Inno signing tool does not exist.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_CERT_SHA1 (
  echo ERROR: FABLE_INNO_CERT_SHA1 is required for Authenticode signing.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_EXPECTED_PUBLISHER_SUBJECT (
  echo ERROR: FABLE_INNO_EXPECTED_PUBLISHER_SUBJECT is required for Authenticode verification.
  goto :missing_inno_signing
)
if not defined FABLE_INNO_TIMESTAMP_URL (
  echo ERROR: FABLE_INNO_TIMESTAMP_URL is required for Authenticode timestamping.
  goto :missing_inno_signing
)
"%FABLE_INNO_SIGNTOOL_PATH%" sign /sha1 "%FABLE_INNO_CERT_SHA1%" /fd sha256 /tr "%FABLE_INNO_TIMESTAMP_URL%" /td sha256 "%INNO_OUTPUT_DIR%\%INNO_INSTALLER%"
if errorlevel 1 (
  echo ERROR: Authenticode signing of the final Inno installer failed.
  goto :failed
)
"%FABLE_INNO_SIGNTOOL_PATH%" verify /pa "%INNO_OUTPUT_DIR%\%INNO_INSTALLER%"
if errorlevel 1 (
  echo ERROR: Authenticode verification of the final Inno installer failed.
  goto :failed
)
powershell -NoProfile -NonInteractive -Command "$signature = Get-AuthenticodeSignature -FilePath '%INNO_OUTPUT_DIR%\%INNO_INSTALLER%'; if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -cne $env:FABLE_INNO_EXPECTED_PUBLISHER_SUBJECT -or $signature.SignerCertificate.Thumbprint.ToUpperInvariant() -ne $env:FABLE_INNO_CERT_SHA1.ToUpperInvariant()) { exit 1 }"
if errorlevel 1 (
  echo ERROR: Authenticode publisher subject and thumbprint policy failed.
  goto :failed
)
set "FABLE_PROJECT_ROOT=%~dp0"
set "FABLE_INNO_PACKAGE_OUTPUT_DIR=%INNO_OUTPUT_DIR%"
set "FABLE_INNO_PACKAGE_VERSION=%RELEASE_VERSION%"
set "FABLE_INNO_INSTALLER_PATH=%INNO_OUTPUT_DIR%\%INNO_INSTALLER%"
"%~dp0src-tauri\target\release\fable-inno-package.exe"
if errorlevel 1 (
  echo ERROR: Inno manifest generation or independent verification failed.
  goto :failed
)
if not exist "%INNO_OUTPUT_DIR%\%INNO_MANIFEST%" (
  echo ERROR: Inno update manifest was not produced.
  goto :failed
)
for %%F in ("%INNO_OUTPUT_DIR%\%INNO_MANIFEST%") do if %%~zF EQU 0 (
  echo ERROR: The signed Inno update manifest is empty.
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
move "%INNO_OUTPUT_DIR%\%INNO_MANIFEST%" "%OUTPUT_DIR%\%INNO_MANIFEST%" >nul
if errorlevel 1 (
  echo ERROR: Unable to move the verified Inno update manifest into the release directory.
  goto :failed
)
rmdir "%STAGING_DIR%" >nul 2>nul

echo Fable Launcher Beta %RELEASE_VERSION% artifacts:
for %%F in ("%OUTPUT_DIR%\%INSTALLER%" "%OUTPUT_DIR%\%SIGNATURE%" "%OUTPUT_DIR%\%INNO_INSTALLER%" "%OUTPUT_DIR%\%INNO_MANIFEST%") do echo %%~nxF - %%~zF bytes
popd
endlocal
exit /b 0

:missing_signing
echo Configure the public-key path and private signing key in this PowerShell session.
echo Required variables: FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH and TAURI_SIGNING_PRIVATE_KEY.
echo Set TAURI_SIGNING_PRIVATE_KEY_PASSWORD only if the private key has a passphrase.
echo Then run .\build-release.cmd from that same session. Secret values are never displayed.
goto :failed

:missing_inno_signing
echo Configure the dedicated Inno manifest signing metadata before building release artifacts.
echo Required variables: FABLE_INNO_MANIFEST_KEY_ID, FABLE_INNO_MANIFEST_SIGNATURE.
echo Required release metadata: FABLE_INNO_RELEASE_SEQUENCE, FABLE_INNO_ISSUED_AT, FABLE_INNO_EXPIRES_AT, FABLE_INNO_PACKAGE_BASE_URL.
echo Required Authenticode metadata: FABLE_INNO_SIGNTOOL_PATH, FABLE_INNO_CERT_SHA1, FABLE_INNO_EXPECTED_PUBLISHER_SUBJECT, FABLE_INNO_TIMESTAMP_URL.
echo No production Inno signing key or publisher identity is included in this repository.
goto :failed

:failed
popd
endlocal
exit /b 1
