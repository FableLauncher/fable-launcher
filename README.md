<h1 align="center"><img src="src/assets/branding/fable-logo-transparent.png" alt="Fable Launcher logo" height="38" align="middle"> &nbsp; Fable Launcher</h1>

<p align="center">By&nbsp;<img src="src/assets/branding/wisp-studios.png" alt="Wisp Studios logo" height="32" align="middle">&nbsp;<strong>Wisp Studios</strong></p>

<p align="center">A desktop launcher for managing and playing Minecraft: Java Edition.</p>

<p align="center"><a href="https://fablelauncher.lol/">Website</a>&nbsp;·&nbsp;<a href="https://docs.fablelauncher.lol/">Documentation</a>&nbsp;·&nbsp;<a href="https://discord.gg/BMNJB46sA8">Discord</a></p>

<p align="center"><a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a></p>

## About

Fable Launcher brings Minecraft: Java Edition instance management, mod discovery, account profiles, and appearance tools together in a native desktop application built with Tauri, Rust, React, and TypeScript.

The checked-in release configuration targets Windows NSIS installers. The repository does not establish other operating systems as supported release targets.

## Features

- Create, organize, launch, import, export, and manage separate Minecraft instances.
- Install and manage Fabric, Forge, NeoForge, and Quilt loader versions.
- Browse and install compatible mods, modpacks, resource packs, shaders, and data packs from Modrinth.
- Sign in with a Microsoft account or create an offline local profile.
- Manage Minecraft profile skins and capes, with local appearance options for offline profiles.
- Manage Java runtimes, storage, and launcher preferences from Settings.

## Getting started

Development is currently documented for Windows, the configured release target. Install [Git for Windows](https://git-scm.com/download/win), [Node.js](https://nodejs.org/en/download) (`^20.19.0` or `>=22.12.0`), [Rust](https://www.rust-lang.org/tools/install), the [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/), and the [WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/). See the [complete development setup guide](docs/guides/development.md) for prerequisites and troubleshooting.

```powershell
git clone https://github.com/FableLauncher/fable-launcher.git
Set-Location fable-launcher
npm ci
npm run tauri dev
```

## Building

For version checks, Windows NSIS and Inno Setup builds, artifact locations, and signing status, follow the [production release guide](docs/building-release.md).

## Contributing

Issues and focused pull requests are welcome. Read the [contribution guide](docs/guides/contributing.md) and run the relevant project tests and checks before opening a pull request.

## Forking

To maintain an independent version, fork this repository and review its product identity, Tauri identifier, icons, release settings, update configuration, and third-party service identifiers. The [forking guide](docs/guides/contributing.md#fork-the-project) covers the workflow and configuration considerations.

## Documentation

Start at the [documentation index](docs/README.md) for development, release-building, contribution, and forking guidance.

## Website & Community

- **Website:** [fablelauncher.lol](https://fablelauncher.lol/)
- **Documentation:** [docs.fablelauncher.lol](https://docs.fablelauncher.lol/)
- **Discord Community:** [Join Fable Launcher on Discord](https://discord.gg/BMNJB46sA8)
- [Report a bug or request a feature](https://github.com/FableLauncher/fable-launcher/issues)

## License and attribution

Fable Launcher's original first-party code and original assets are copyright 2026 Wisp Studios. Fable Launcher is distributed under the Apache License 2.0 (Apache-2.0); see [LICENSE](LICENSE) for the complete terms. This attribution covers only original project material and does not claim ownership of third-party dependencies or externally sourced material, which remain subject to their own terms and attributions. [`NOTICE`](NOTICE) records the project's attribution scope.

## Acknowledgements

Fable Launcher is built with [Tauri](https://tauri.app/), [Rust](https://www.rust-lang.org/), [React](https://react.dev/), [TypeScript](https://www.typescriptlang.org/), and [Vite](https://vite.dev/). It integrates with Modrinth for content discovery and Discord Rich Presence. These projects, services, and their marks belong to their respective owners.
