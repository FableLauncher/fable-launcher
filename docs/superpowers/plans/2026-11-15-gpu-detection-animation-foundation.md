# GPU Detection and Animation Foundation Implementation Plan

> Native implementation in this Copilot session. No subagents will be used.

**Goal:** Add Windows GPU adapter inventory and a reusable, reduced-motion-aware animation foundation without shipping an unsupported WebView2 setting.

**Architecture:** Add a narrow Rust DXGI inventory module that returns adapter identifiers, names, flags, and memory data, with conservative type inference and no active-renderer claims. Add shared CSS motion tokens and a typed transition utility that consume existing application and OS reduced-motion preferences. Do not add a runtime animation dependency or apply Phase 2 animations.

**Tech Stack:** Tauri 2, Rust, DXGI via Windows bindings, React/TypeScript, CSS, Node test runner, Cargo tests.

**Spec:** User-provided “Fable Launcher — Phase 1: GPU Detection, Hardware Acceleration & Animation Foundation”.

## Global Constraints

- Default Hardware Acceleration state is ON; preserve existing settings data and defaults.
- Do not display GPU models, renderer status, performance metrics, or additional GPU controls.
- Do not force a GPU adapter, disable GPU blocklists, or ship unstable browser arguments.
- Respect WebView2 startup-time configuration and restart requirements; do not claim dynamic changes that did not occur.
- Do not implement Phase 2 animations or redesign existing screens.
- Preserve existing launcher behavior, settings, security boundaries, and reduced-motion behavior.

## Review Focus

- DXGI factory or adapter enumeration errors: return a safe error instead of crashing startup.
- Software, virtual, low-memory, and inaccessible adapters: retain raw hardware facts and avoid overconfident type labels.
- Hybrid GPU systems: never equate the preferred or enumerated adapter with the active WebView2 renderer.
- Legacy `launcher.json` files: missing preference fields must deserialize using existing defaults.
- OS reduced-motion and the persisted animation intensity: both must suppress movement/scale while preserving usability.

---

### Task 1: Inventory Skills and Existing Architecture

**Files:** No project files.

- [x] Inventory repository and user-level Copilot skills.
- [x] Search trusted skill sources; install and verify only the compatible `motion-foundations` skill.
- [x] Read Settings persistence, Tauri startup/window creation, DXGI/WebView2 documentation, and existing motion rules.
- [x] Record that Microsoft documents `--disable-gpu` as a browser flag and warns production apps not to rely on browser flags; no stable WebView2 acceleration property was found.

### Task 2: Enumerate Windows GPU Adapters

**Files:**
- Create: `src-tauri/src/gpu.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/Cargo.toml` only if a direct Windows API binding is required.
- Test: `src-tauri/src/gpu.rs` unit tests.

- [x] Test DXGI descriptor classification for integrated-like, dedicated-like, software, and unknown adapters.
- [x] Enumerate adapters with `IDXGIFactory1::EnumAdapters1` and `IDXGIAdapter1::GetDesc1`; capture description, vendor/device IDs, LUID, memory sizes, and software flag.
- [x] Return adapter inventory through a narrow Tauri command without adding GPU UI or claiming active WebView2 usage.
- [x] Run focused Rust tests and a Windows-host enumeration smoke test; the current Windows host returned at least one adapter.

### Task 3: Add Reusable Motion Primitives

**Files:**
- Create: `src/features/motion/tokens.ts`
- Create: `src/features/motion/foundation.css`
- Modify: `src/main.tsx` to load the foundation.
- Test: `tests/motion-foundation.test.mjs`.

- [x] Test centralized duration/easing tokens, transition construction, reduced-motion selectors, and transform/opacity-only utilities.
- [x] Implement CSS custom-property tokens and typed transition helpers with configurable duration names.
- [x] Honor both persisted animation intensity and `prefers-reduced-motion`; do not adopt any utilities in existing pages during Phase 1.
- [x] Run focused Node tests, the full Node test command, and TypeScript checking.

### Task 4: Resolve Hardware Acceleration Control

**Files:** None until a supported production control is identified or the user explicitly changes the constraint.

- [x] Do not add a cosmetic toggle or persist a preference that cannot affect WebView2.
- [x] Do not ship `--disable-gpu`: Microsoft’s WebView2 guidance labels browser flags as test/diagnostic configuration and says production apps should not rely on them.
- [x] Report the incompatibility between a functional OFF toggle and the no-unstable-browser-arguments requirement; request a decision before relaxing that requirement.

### Task 5: Verification and Report

- [x] Run focused Rust and Node tests, changed-file Rust formatting, TypeScript checking, and the production build. Root-only `cargo fmt --check --config skip_children=true` plus direct `rustfmt --check` for `gpu.rs` pass. Full recursive `cargo fmt --check` reports unrelated formatting differences in `src-tauri/src/skins.rs`.
- [x] Run the full repository test suites. Cargo passes 372 library tests plus 26 helper tests; after the audit fix, Node passes all 307 tests.
- [x] Clearly separate mocked adapter classification tests from the passing Windows-host DXGI enumeration smoke test. Active WebView2 adapter identification was not possible through a supported API found in the research.
- [ ] Report skills installed/unavailable, active WebView2 adapter limitations, and the unresolved acceleration toggle.

## Verification Audit (2026-11-15)

### Updater Test Root Cause

`tests/update-flow.test.mjs` reads `github_updater.rs` as UTF-8 while preserving Windows CRLF. Its helper launch check searched for a multiline substring containing LF only, so `indexOf` returned `-1` on this Windows checkout and failed before evaluating the intended launch-before-exit ordering. The updater implementation itself already launches the helper, waits for its authentication status, returns to the caller, and then calls `app.exit(0)`. The fix normalizes CRLF to LF in the test's source string; the assertion remains unchanged. The updater test file passes independently (21/21), and the complete Node suite passes (307/307).

### GPU and Motion Audit

- DXGI inventory is limited to installed adapter descriptors. `IntegratedLike` and `DedicatedLike` are inferred from memory layout; they are not definitive hardware classes. Software adapters are identified from the DXGI software flag. DXGI failures return an error; an empty adapter list remains a valid result.
- The Tauri command does not select an adapter, expose a GPU UI, or identify the active WebView2 renderer. No supported active-renderer API was found.
- Motion tokens cover durations, transform durations, easing, movement distance, and scale. The typed helper allows only opacity and transform; reduced modes disable transforms while allowing brief opacity feedback. Nothing applies the classes to existing screens in Phase 1.
- Skills installed globally for GitHub Copilot: `motion-foundations` and `vercel-react-best-practices`. No trustworthy DXGI/GPU or WebView2-specific skill was found; project Rust/Tauri, TypeScript, accessibility, testing, and review skills were available.

### Phase Status

**PARTIAL.** The Hardware Acceleration ON/OFF setting remains deferred as explicitly required by the audit instructions: WebView2 offers no supported production-safe per-app acceleration switch in the investigated API surface, and the available `--disable-gpu` mechanism is a browser flag that Microsoft warns production applications not to rely on. Reconsider only if Microsoft provides a supported per-app production API or the product explicitly revises this constraint. The active WebView2 GPU remains unknown.
