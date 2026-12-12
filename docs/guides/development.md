# Development Setup

This guide covers building Fable Launcher from source. The checked-in Tauri configuration creates Windows NSIS bundles; Windows is the only project release target documented here. Other operating-system builds are not established by the repository's packaging configuration.

## Prerequisites

Install the following tools:

1. [Git for Windows](https://git-scm.com/download/win) to clone the repository.
2. [Node.js](https://nodejs.org/en/download) and npm. The locked Vite version requires Node.js `^20.19.0` or `>=22.12.0`.
3. [Rust](https://www.rust-lang.org/tools/install) using rustup. Cargo is installed with the Rust toolchain.
4. [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/). Select **Desktop development with C++** in the installer.
5. [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/). Windows 10 version 1803 and later normally include the runtime; use the Tauri prerequisites guide if it is missing.

See the [official Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for the current system requirements. VS Code, the Tauri extension, and rust-analyzer are optional editor tools.

## Clone and install

From PowerShell:

```powershell
git clone https://github.com/FableLauncher/fable-launcher.git
Set-Location fable-launcher
npm ci
```

`npm ci` installs the exact frontend dependency tree recorded in `package-lock.json`. The normal development flow does not require release-signing credentials.

## Run the desktop app

```powershell
npm run tauri dev
```

This invokes the Tauri development command, starts the Vite frontend, and runs the Rust desktop application. `npm run dev` starts only the Vite frontend and is not a substitute for testing native Tauri behavior.

## Build and test changes

Run the relevant checks from the repository root:

```powershell
npm test
npm run i18n:check:strict
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

- `npm test` runs the frontend and repository-maintenance Node test suites.
- `npm run i18n:check:strict` validates translation catalogues and reviewed frontend/Rust localization coverage.
- `npm run build` runs TypeScript checking and builds the Vite frontend.
- `cargo test --manifest-path src-tauri/Cargo.toml` runs the Rust crate tests.

To confirm generated application version metadata is synchronized, run:

```powershell
npm run check-version
```

## Setup troubleshooting

- **Node version or dependency errors:** confirm `node --version` satisfies the range above, then rerun `npm ci` from the repository root.
- **Rust target or linker errors:** install the Microsoft C++ Build Tools workload and restart the terminal so the toolchain is visible.
- **WebView creation or missing-runtime errors:** install or repair the WebView2 Evergreen Runtime, then restart Fable Launcher.
- **A native build fails after a toolchain install:** open a new terminal and rerun the failing command so updated `PATH` values are loaded.
- **Release builder rejects Cargo:** `build-release.cmd` specifically requires Rust and Cargo `1.100.0`; ordinary development does not use that script-specific pin. See [Building releases](../building-release.md).

