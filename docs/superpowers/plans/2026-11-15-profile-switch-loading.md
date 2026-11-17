# Profile Switch Loading Implementation Plan

> **For agentic workers:** Implement natively in this session. Keep each change covered by a focused test before changing production code.

**Goal:** Show an accessible, non-blocking loading state while an existing account switch is pending, without flashing for a switch that resolves before the next paint.

**Architecture:** Keep `accountState` authoritative until Tauri `select_account` succeeds. A small single-flight account-switch runner owns pending/race cleanup and defers the visual pending signal to the next animation frame; completion before that frame cancels the signal. `TopBar` presents the status in the existing fixed-size account selector and disables only that selector during a switch.

**Tech Stack:** React 19, TypeScript, Tauri 2 invoke, CSS motion tokens, Node test runner.

**Spec:** User request, “Fable Launcher — Fix Missing Profile-Switching Loading State” (2026-11-15).

## Global Constraints

- Do not change account storage, authentication, or Rust `select_account` persistence semantics.
- Preserve the currently active profile unless the Tauri selection succeeds.
- Do not use arbitrary loading delays or progress simulation.
- Do not block unrelated launcher interaction.
- Preserve the existing offline-profile create/edit dialog's own save state.
- Reuse `src/features/motion/foundation.css` tokens and honor OS, reduced, and off motion settings.

## Review Focus

- A switch resolving before the first animation frame must not flash a busy state; test with an unflushed frame callback.
- A rejected switch must keep the previous account state, release the single-flight gate, and allow retry; test rejection then retry.
- Repeated requests while pending must not issue another backend operation; test two overlapping requests and verify one operation.
- Success must commit account state before dismissing the visible busy state; test event ordering.
- Reduced/off/system reduced motion must remove spinner/transition motion while leaving the text and busy semantics available; test CSS token selectors.

---

### Task 1: Account Switch Runner

**Files:**
- Create: `src/features/accounts/profileSwitch.ts`
- Test: `tests/profile-switch.test.mjs`

**Interface:** A single-flight `runProfileSwitch` accepts an async operation, pending-state callback, and injectable animation-frame scheduler. It returns a discriminated result for started/busy requests, propagates operation failure, always releases its lock, and reports visible pending only if still active at the next frame.

- [x] Write tests for delayed success, synchronous completion without visible pending, overlapping requests, rejection cleanup, and retry after rejection.
- [x] Run focused tests and confirm the intended failures before implementing the runner.
- [x] Implement the runner with no timeout; use animation-frame scheduling only for paint eligibility.
- [x] Rerun the focused test and confirm success/failure/rapid-request behavior.

### Task 2: App and Account Selector

**Files:**
- Modify: `src/App.tsx`
- Modify: `src/components/layout/TopBar.tsx`
- Modify: `src/fable-theme.css`
- Test: `tests/profile-switch.test.mjs`

- [x] Route existing-account selection variants through the runner; commit `AccountState` only after `select_account` resolves and retain existing toast handling on failure.
- [x] Pass `profileSwitching` into `TopBar`; keep the current profile visible, show “Switching profile…” with an animated lucide indicator and polite status announcement, and block only account-selector activation.
- [x] Add tokenized fade/transform feedback without changing the account button's geometry; pause spinner motion for OS/reduced/off settings.
- [x] Add focused integration/source assertions for TopBar busy semantics, commit-after-success, failure feedback, and reduced-motion selectors.
- [x] Run focused profile/account tests and TypeScript checking.

### Task 3: Verification

**Files:**
- No additional implementation files unless a regression is found.

- [x] Run the full Node test suite, standalone TypeScript check, production build, and `git diff --check`.
- [x] Switch between two saved profiles in the current native Tauri app and restore the original active profile. The native operation completed before first paint, so the no-flash path was exercised; delayed visibility and rejection/retry were covered by runner tests.
- [x] Record native verification limits and actual test totals; do not claim a switch spinner appeared if the operation completed before the first visible frame.

## Verification Record

- `npm test`: 343/343 passed, including 7 profile-switch tests.
- `npx tsc --noEmit`: passed; `npm run build`: passed. Vite retains its existing large-chunk advisory.
- `git diff --check`: passed with existing CRLF warnings in `src-tauri/Cargo.lock` and `src-tauri/src/lib.rs`.
- Native Tauri: selected `FableSynce94` from `Not_ItzDark`, verified the topbar profile changed, then restored `Not_ItzDark`. The native call finished before the first paint, so no busy indicator was expected to appear. Native failure was not forced against the saved profile; rejection/recovery was verified in the runner test.

## Self-Review

- Scope is limited to the existing-account selection path. Startup reconciliation and offline profile creation/edit keep their current behavior.
- The backend serializes writes; the frontend runner prevents overlapping user switches and stale completion ordering.
- A backend operation that resolves before the first paint cancels the scheduled pending signal, avoiding a synchronous flash without a timer.