# Building Production Releases

Fable Launcher's checked-in production bundle target is Windows NSIS. The repository's sole interactive release command, `build-release.cmd`, builds an unsigned manual Inno Setup installer. There is no checked-in automated release workflow or configured Windows Authenticode signing.

## Prepare the release environment

Start with the [development setup guide](guides/development.md). For Windows release builds, install:

- [Node.js](https://nodejs.org/en/download) with npm, following the version range in the development guide.
- [Rust](https://www.rust-lang.org/tools/install) and Cargo. The interactive release command requires **both Rust and Cargo 1.100.0**.
- [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) and the [WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/), as required by Tauri on Windows.
- [Inno Setup 6](https://jrsoftware.org/inno-setup/downloads#v6), which provides `ISCC.exe`.
- Windows PowerShell, which the release command uses to calculate the installer SHA-256.

The builder searches `ISCC_PATH`, `ISCC`, the standard Inno Setup 6 installation locations, and `PATH`. Set `ISCC_PATH` to the full `ISCC.exe` path if it is installed elsewhere.

## Check version metadata

The release builder asks for the version and Beta or Stable channel, updates [`src/config/appVersion.ts`](../src/config/appVersion.ts), then synchronizes the related Tauri and Cargo metadata. Check the current values before starting:

```powershell
npm run check-version
```

## Build the configured Tauri NSIS bundle

Run this from the repository root:

```powershell
npm run tauri build
```

The checked-in [`src-tauri/tauri.conf.json`](../src-tauri/tauri.conf.json) selects the `nsis` bundle target. The NSIS installer is written beneath `src-tauri/target/release/bundle/nsis/`. Updater artifacts are disabled by default; this configuration does not provide an updater-signed release.

## Build the interactive Inno Setup installer

From a Windows command prompt at the repository root, run the sole interactive manual release command:

```bat
build-release.cmd
```

The command verifies the pinned Rust/Cargo versions and Node.js, then runs `scripts/interactive-release-builder.mjs`. The builder:

1. Confirms the requested version, channel, and output overwrite.
2. Synchronizes the selected version metadata.
3. Runs the frontend production build.
4. Builds the `fable-launcher` and `fable-launcher-updater` Rust binaries with the Tauri updater disabled.
5. Stages the application icon and invokes Inno Setup 6 directly using [`installer/FableLauncher-Inno.iss`](../installer/FableLauncher-Inno.iss).
6. Verifies that the installer is a Windows PE executable, calculates its SHA-256 checksum, and installs the matching installer/checksum pair into the release destination.

The expected artifacts are:

```text
release/<version> Beta/FableLauncher-<version>-Beta.exe
release/<version> Beta/FableLauncher-<version>-Beta.exe.sha256
```

For Stable releases, the folder and filenames use `Stable` instead. The installer and checksum are staged before being placed in the final folder; matching existing outputs require confirmation, and unrelated files are preserved. The build does not produce a separately packaged portable application.

## Signing status

The repository does not currently configure Windows Authenticode signing or a signed updater-release command. The manual Inno installer has a SHA-256 checksum, which detects file changes but is not a code signature. Do not describe either installer as Authenticode-signed or updater-signed.

## Validate before distribution

1. Confirm the version, release channel, and expected artifact names.
2. Verify that both files exist and that the installer is non-empty.
3. Compare the `.sha256` value with a fresh hash:

   ```powershell
   Get-FileHash -Algorithm SHA256 "release\<version> Beta\FableLauncher-<version>-Beta.exe"
   ```

4. Install and launch the installer on a clean Windows test environment. Check startup, account setup, instance launch, and the update behavior relevant to the tested build.
5. Ensure release notes and distribution pages accurately describe the output and its unsigned status.

The builder validates the generated PE format and checksum, but a successful build does not replace installing and testing the artifact.
