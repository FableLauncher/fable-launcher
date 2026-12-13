# Contributing and Forking

Contributions should preserve Fable Launcher's existing behavior and security boundaries. Start with a focused change, run the checks relevant to it, and include a regression test when changing behavior.

## Repository layout

- `src/` — React and TypeScript interface, feature logic, localization, and UI assets.
- `src-tauri/` — Rust application, Tauri commands, Minecraft/account services, and Windows packaging configuration.
- `scripts/` — development, release, localization, and repository-validation tools.
- `scripts/data/` — tracked data used by repository tooling, including the localization audit inventory.
- `tests/` — Node.js tests for frontend logic, integration contracts, and repository scripts.
- `docs/` — public developer guides.
- `installer/` — the Inno Setup installer definition.
- `src-tauri/tauri.conf.json` — Tauri application metadata, frontend commands, security policy, and bundle targets.

The Tauri host runs the React/Vite frontend in a native webview. Frontend code calls Rust functionality through Tauri's IPC commands and events; Rust owns native operations such as Minecraft installation, account operations, filesystem access, and process launching.

## Make and validate a change

1. Create a focused branch:

   ```powershell
   git switch -c my-change
   ```

2. Make the smallest change that addresses the issue. Keep user-facing text localized and follow the existing TypeScript, Rust, and UI patterns.
3. Add or update tests for behavior changed by the patch.
4. Run relevant checks. The main project checks are:

   ```powershell
   npm test
   npm run i18n:check:strict
   npm run build
   cargo test --manifest-path src-tauri/Cargo.toml
   ```

5. Review `git diff` and `git status` to ensure only intended files changed, then open a pull request with the problem, solution, and verification results.

## Fork the project

1. Use GitHub's **Fork** action on [FableLauncher/fable-launcher](https://github.com/FableLauncher/fable-launcher).
2. Clone your fork and add the upstream repository:

   ```powershell
   git clone https://github.com/FableLauncher/fable-launcher.git
   Set-Location fable-launcher
   git remote add upstream https://github.com/FableLauncher/fable-launcher.git
   npm ci
   ```

3. Follow [Development Setup](development.md) to install the native build prerequisites.
4. Before distributing an independent fork, review the product name, Tauri identifier, application icons, version/release settings, update endpoints and keys, analytics configuration, and any third-party application identifiers. Replace project-owned branding and service configuration as appropriate.
5. Keep private signing keys, OAuth credentials, and other secrets outside the repository. Review [`LICENSE`](../../LICENSE) and [`NOTICE`](../../NOTICE); third-party dependencies and assets remain subject to their own terms and attribution.

The Windows packaging configuration is the repository's verified release target. Do not assume that a fork is production-ready on another operating system without validating its build and runtime behavior there.
