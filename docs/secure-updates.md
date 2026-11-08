# Secure Updates

## Current Tauri/NSIS updater

The signed Tauri updater is the only active automatic update path. It is disabled by default and is enabled only for builds with an explicit Tauri updater public key and signing configuration. Beta and Stable use fixed release pointers generated for the configured channel. The application uses Tauri's verified `downloadAndInstall` operation and real download progress events; failed checks leave the launcher usable.

`build-signed-release.cmd` creates the signed NSIS release. The NSIS AppId and updater behavior are unchanged by Phase 1. Do not use the Tauri `latest.json` or minisign signature to authorize an Inno installer.

The interactive `build-release.cmd` creates the versioned manual Inno release and its SHA-256 checksum. The Inno installer is not Authenticode-signed. Its build requires no certificate, SignTool, publisher identity, or timestamp service. The standalone `build-inno-release.cmd` builds the installer without release metadata and refuses to overwrite an existing output directory.

## Phase 1 transition

Phase 1 removes the old Inno manifest, Ed25519/JCS verification, sequence allocation, replay state, automatic checks, and manifest-based installation handoff. The Inno Setup package remains independently buildable with its existing AppId (`com.fablelauncher.app-manual`) and default directory (`%LOCALAPPDATA%\\Fable Launcher Manual`). The reusable installer coordination helper is retained, but no Inno update checker or downloader invokes it during Phase 1.

A replacement Inno update system is planned for Phase 2 and is not implemented. Until then, Settings reports that automatic updates are temporarily unavailable; normal launcher startup and the separate Tauri/NSIS updater remain available.
