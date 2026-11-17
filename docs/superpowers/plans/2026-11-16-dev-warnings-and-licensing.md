# Development Warnings and Licensing Implementation Plan

> **For agentic workers:** Work through the tasks in order and verify each warning fix before proceeding.

**Goal:** Resolve project-caused frontend, Vite, and Rust development/build warnings, and accurately attribute original Fable Launcher code to Wisp Studios under Apache-2.0.

**Architecture:** Keep the existing Tauri single-instance process running. Use the already-running `npm run tauri dev` session as the runtime context and non-conflicting TypeScript/Vite/Cargo checks for reproducible diagnostics. Apply size-based Rolldown splitting, compile test-only Rust helpers only in test builds, remove the unregistered orphan import command, and add SPDX headers only to eligible first-party text sources.

**Tech Stack:** React, TypeScript, Vite 8/Rolldown, Tauri 2, Rust/Cargo, Node test runner.

**Spec:** User request in the 2026-11-16 session, “Fix All Development Warnings & Apply Wisp Studios Copyright.”

## Global Constraints

- Do not terminate the active Fable Launcher process or bypass single-instance protection.
- Do not modify updater/installer behavior or unrelated business logic.
- Do not suppress compiler or Vite warnings.
- Exclude dependencies, generated files, build outputs, binaries, Minecraft assets, official provider logos, and template assets from Wisp ownership claims.
- Preserve the complete existing Apache License 2.0 text and third-party attributions.
- Add `Copyright 2026 Wisp Studios` and `SPDX-License-Identifier: Apache-2.0` only to eligible first-party text sources with safe comment syntax.

## Review Focus

- Rolldown size groups must preserve lazy loading, module side-effect order, and app behavior; verify production output has no oversized chunk warning.
- Rust helpers used only by unit tests must remain available to tests while disappearing from production builds.
- The unregistered import command must have no frontend or registered-command callers before removal.
- Headers must not enter binary, asset, generated, lock, or third-party files.
- License and NOTICE language must clearly distinguish first-party code from third-party assets and dependencies.

---

### Task 1: Resolve compiler/build warnings

**Files:** `vite.config.ts`, `src-tauri/src/instances/import.rs`, `src-tauri/src/loaders.rs`, `src-tauri/src/skins.rs`, `tests/`.

- [ ] Add regression checks for size-based splitting and test-only Rust helpers.
- [ ] Confirm the import command is neither registered nor called; remove it and its private helper if confirmed orphaned.
- [ ] Put test-only helper functions behind `#[cfg(test)]` without changing production logic.
- [ ] Configure Rolldown size-based code splitting and verify `npm run build` emits no >500 kB chunk warning.
- [ ] Run focused tests and `cargo check --locked`.

### Task 2: Apply first-party licensing

**Files:** `LICENSE`, `NOTICE`, `README.md`, `package.json`, `src-tauri/Cargo.toml`, eligible code/config/script/test sources.

- [ ] Test for Apache license text, Wisp NOTICE attribution, package metadata, and headers in eligible sources.
- [ ] Preserve the existing complete Apache-2.0 LICENSE; add a NOTICE that explicitly excludes third-party material.
- [ ] Add SPDX headers to first-party TypeScript/JavaScript/CSS/Rust/scripts/tests and comment-capable first-party configuration, excluding generated/template/asset sources.
- [ ] Add Apache-2.0 package metadata and update the README's licensing pointer.
- [ ] Verify file counts and exclusions, run the focused license test, complete project checks, and `git diff --check`.

## Known Verification Constraint

A Tauri dev session was already running when work began. The active process tree confirms `npm run tauri dev`, Vite on port 1420, Cargo, and the existing app process. Do not start a competing dev session; retain this limitation in the report if the original terminal buffer remains unavailable.
