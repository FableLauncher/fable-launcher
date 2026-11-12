# Skin System Behaviour Implementation Plan

> Native implementation in the existing Fable Launcher architecture. Do not commit changes or modify production configuration.

**Goal:** Keep selected, applied, and saved skin state independent and reliable per account, while making Saved Skin interactions and removal safe.

**Architecture:** Keep skin metadata in the existing per-account cosmetics directory and keep Tauri commands authoritative for persistent/application state. Add only the missing selection metadata and transactional operations; retain the current offline appearance provider and authenticated Minecraft Services uploader. Keep React state derived from confirmed backend state, with Browse selection persisted using the existing skin library command boundary.

**Tech Stack:** React 19, TypeScript, Tauri 2, Rust, Node test runner, Cargo tests, Windows UI Automation and desktop capture.

**Spec:** User-provided “Fable Launcher — Complete Skin System Behaviour, Application and UI Refinement”.

## Global Constraints

- Preserve existing uncommitted changes and user data.
- Selection, preview, save, and application remain independent; only confirmed application is Applied.
- Keep Microsoft authentication, Mosaicary contracts, skin validation/staging, and the Offline launch provider.
- Do not delete real Saved Skins during testing; use disposable data only.
- Do not redesign unrelated Skins or Cape behavior, install unrelated dependencies, or commit.
- Do not claim native, Minecraft, or Minecraft Services verification without actual evidence.

## Review Focus

- Old skin metadata migration: preserve prior selected and active Offline references while adding independent category selections.
- Missing or corrupt selected assets: clear/fallback safely without applying another skin.
- Account changes during async browse/apply operations: reject stale results and do not leak a preview or active reference.
- Duplicate imports with the same texture but different model or attribution: reuse only matching hash-plus-model entries and retain existing metadata.
- Applied-skin removal or model edit failure: preserve the last confirmed active reference and saved asset until restoration/reapplication succeeds.

---

### Task 1: Persist Independent Skin Selection

**Files:**
- Modify: `src-tauri/src/skins.rs`
- Modify: `src/features/skins/model.ts`
- Modify: `src/pages/Skins.tsx`
- Modify: `src/components/skins/MosaicaryBrowser.tsx`
- Test: `src-tauri/src/skins.rs` unit tests
- Test: `tests/skin-library.test.mjs`

**Interfaces:** Extend the existing `SkinMetadata`/`SkinLibrary` contract additively with a selection discriminator and saved/default/browse references. Selection commands update only the selection fields. Browse restoration resolves its stored provider ID through the existing catalogue and gracefully clears an unavailable reference.

- [ ] Add failing Rust and TypeScript tests for independent saved/default/browse selections, per-account restore, and selection-only commands leaving applied references unchanged.
- [ ] Run the focused Rust and Node tests and confirm the new cases fail for missing behavior.
- [ ] Implement additive metadata migration and account-scoped selection persistence without a second storage system.
- [ ] Restore each category's preview after account/category changes; guard async browse results by account and request identity.
- [ ] Rerun focused tests and add restart/missing-reference assertions.

### Task 2: Make Apply, Edit, and Remove Transactional

**Files:**
- Modify: `src-tauri/src/skins.rs`
- Modify: `src/pages/Skins.tsx`
- Modify: `src/components/skins/SkinPreview.tsx`
- Modify: `src/components/skins/MosaicaryBrowser.tsx`
- Test: `src-tauri/src/skins.rs` unit tests
- Test: `tests/skin-library.test.mjs`

**Interfaces:** Keep `apply_offline_skin`, `apply_minecraft_skin`, and `apply_minecraft_default_skin` as the application mechanisms. Add a remove flow that restores the target account's default through its existing mechanism before calling the removal command; never delete active metadata or files first. Applied model edits must await the relevant application confirmation before showing the updated active identity.

- [ ] Add failing tests for applied and unapplied model edits, active-skin restoration ordering, failed restoration preservation, and duplicate apply prevention.
- [ ] Run focused tests and confirm the new cases fail.
- [ ] Implement Offline and Microsoft restore/reapply flows, keeping errors separate from selection and preserving prior active state on failure.
- [ ] Make selected-skin removal fall back to the same account's confirmed active skin without applying it.
- [ ] Rerun focused Rust and Node tests.

### Task 3: Enforce Content-Hash Duplicate Identity

**Files:**
- Modify: `src-tauri/src/skins.rs`
- Modify: `src/pages/Skins.tsx`
- Modify: `src/components/skins/MosaicaryBrowser.tsx`
- Test: `src-tauri/src/skins.rs` unit tests
- Test: `tests/skin-library.test.mjs`

**Interfaces:** Use the existing SHA-256 metadata field and `find_duplicate_skin` helper for exact texture digest plus exact model identity. A duplicate import returns the existing entry without changing its name or attribution and reports “This skin is already saved.”; Browse may then apply that reused entry only after the user activates Apply.

- [ ] Add failing tests for identical digest/model reuse, identical digest/different model separation, distinct bytes, and preservation of existing attribution/name.
- [ ] Run the focused Rust tests and verify the current pixel/model matcher fails the exact identity cases.
- [ ] Switch duplicate lookup to digest-plus-model without overwriting existing entry metadata or adding files/cards.
- [ ] Rerun focused tests and check current auto-save-before-apply behavior remains intact.

### Task 4: Complete Saved Skin Actions and Account Cleanup

**Files:**
- Modify: `src/components/skins/SkinLibraryCard.tsx`
- Modify: `src/components/skins/SkinPreview.tsx`
- Modify: `src/pages/Skins.tsx`
- Modify: `src-tauri/src/skins.rs`
- Modify: `src-tauri/src/auth.rs`
- Modify: `src/fable-theme.css`
- Test: `tests/skin-library.test.mjs`
- Test: `src-tauri/src/skins.rs` and `src-tauri/src/auth.rs` unit tests

**Interfaces:** Keep the existing preview model editor as the single Edit control, callable from the Saved Skin menu without creating a second editor. Keep rename and removal dialogs. Account deletion detaches active application state but retains the existing per-account saved files and metadata; stable account IDs remain the collection key.

- [ ] Add failing tests for menu actions, event isolation, title truncation, confirmation content, Escape/cancel/unsaved rename behavior, rename invariants, and account deletion preserving files while detaching active state.
- [ ] Run focused tests and confirm missing behavior.
- [ ] Complete the Rename/Edit/Remove menu and dialogs, preserving card geometry and keyboard access.
- [ ] Detach active references during account removal without deleting the skin collection.
- [ ] Rerun focused tests and inspect responsive/keyboard behavior in the native window.

### Task 5: End-to-End Verification

**Files:**
- Modify: relevant existing skin tests only if a regression requires it.
- Screenshots: `artifacts/skin-system-verification/`

- [ ] Run `npm test`, `npx tsc --noEmit`, and `npm run build`.
- [ ] Run `cargo test`, `cargo check`, and `git diff --check`.
- [ ] Launch the built Tauri application and capture/inspect normal, hovered, Applied, selected-unapplied, long-name, menu, rename, model-edit, remove-confirmation, Default-without-menu, and Add Skin states.
- [ ] Verify menu show/hide on hover, pointer exit, and keyboard focus; verify menu actions do not select the underlying card.
- [ ] Exercise rename Save/Cancel/Escape, model edit, remove confirmation Cancel/confirm, and window resizing using disposable data only.
- [ ] Switch among Saved, Default, and Browse selections, switch between two disposable accounts, and restart Fable to verify each account's selection and Applied state restore independently.
- [ ] Verify Offline texture/model resolution with a Fable-managed launch or an end-to-end resolver test; verify Microsoft upload only if a disposable authenticated account is available.
- [ ] Report every unverified interaction and its precise blocker.