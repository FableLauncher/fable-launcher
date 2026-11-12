# Microsoft Skin Application Cooldown Plan

> Native implementation in the existing Fable Launcher architecture. Preserve uncommitted changes; do not commit, push, or deploy.

**Goal:** Enforce one account-scoped Microsoft appearance cooldown shared by Skins, Capes, and Browse, respecting the exact Minecraft Services 429 endpoint and `Retry-After` value.

**Architecture:** Keep cooldown deadlines and the in-flight application lock in one manager owned by the `Skins` page. Pass its snapshot and application wrapper to child sections; one parent timer updates all visible actions. Encode 429 endpoint/retry metadata at Rust response handling boundaries and decode it in the frontend without changing successful application confirmation.

**Tech Stack:** React 19, TypeScript, Tauri 2, Rust, Node test runner, Cargo tests, Windows native Tauri UI.

**Spec:** User-provided “Implement a user-friendly Microsoft account skin application cooldown in Fable Launcher”, including global visibility in Skins, Capes, and Browse.

## Global Constraints

- Preserve existing uncommitted work and account/skin data.
- Enforce at least 3 seconds between Microsoft appearance requests; use a longer server `Retry-After` when supplied.
- Keep one shared cooldown and timer across the three sections; browsing, selecting, and previewing remain enabled.
- Prevent duplicate/concurrent applications; only confirmed success enters Applied state.
- Leave Offline application behavior unchanged; never retry automatically or bypass rate limits.
- Do not commit, push, or deploy.

## Review Focus

- A 429 may come from profile refresh, skin upload, cape mutation, confirmation, or token refresh; preserve the actual endpoint and header.
- Missing, malformed, zero, delta-seconds, and HTTP-date `Retry-After` values must degrade to the 3-second minimum or the correct remaining delay.
- Account changes and tab switches must neither reset nor leak deadlines; a single in-flight lock must block competing applications.
- Failure must preserve selected and applied state; success alone may show Applied.
- Countdown must display 3, 2, 1 for the minimum and honor longer server waits.

## Tasks

### 1. Preserve rate-limit response details

**Files:** `src-tauri/src/skins.rs`, `src-tauri/src/auth.rs`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`; Rust unit tests.

- Add failing tests for `Retry-After` delta-seconds/date parsing and endpoint-bearing 429 errors.
- Propagate 429 metadata from Minecraft Services profile, skin, cape, and credential-refresh responses without changing successful request confirmation.
- Verify focused Rust tests.

### 2. Add shared cooldown manager

**Files:** `src/features/skins/application-cooldown.ts`; `tests/skin-application-cooldown.test.mjs`.

- Add failing tests for countdown labels, min interval, longer retry delay, duplicate lock, and confirmed success.
- Implement one account-keyed manager with a single in-flight lock and deterministic time input.
- Verify focused Node tests.

### 3. Wire all application actions

**Files:** `src/pages/Skins.tsx`, `src/components/skins/CapeLibrarySection.tsx`, `src/components/skins/MosaicaryBrowser.tsx`.

- Pass one snapshot/message and one guarded application wrapper from `Skins` to all sections.
- Disable only affected Apply actions; keep selectors and browsing interactive.
- Show identical live countdown text beside each relevant action and keep Applied dependent on confirmed success.
- Verify cross-section countdown synchronization and Offline behavior with focused tests.

### 4. Verify the native workflow

**Files:** relevant existing tests only; screenshots under `artifacts/skin-application-cooldown/`.

- Run focused tests, full tests, TypeScript/build, and Rust checks.
- Inspect the Windows Tauri UI in Skins, Capes, and Browse, including tab switching while the same countdown continues.
- Report any live Minecraft Services endpoint only when observed; otherwise distinguish traced candidate endpoints from an unobserved 429.