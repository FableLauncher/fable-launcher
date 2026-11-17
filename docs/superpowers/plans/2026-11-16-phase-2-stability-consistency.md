# Phase 2 Stability and Layout Consistency Plan

**Goal:** Stop full-shell navigation flashes, make the Home sidebar width authoritative across routes, and guarantee the profile-switch status is committed before the existing asynchronous account operation runs.

**Architecture:** Keep `App` and the shared shell mounted. Preserve the existing named `main-content` View Transition while removing the browser's unrelated default root cross-fade. Drive every shared workspace grid from the existing `--sidebar-width` token. Keep `AccountState` authoritative until Tauri confirms selection, but publish pending state synchronously through the existing single-flight runner.

**Tech Stack:** React 19.1, TypeScript, CSS, Tauri 2/WebView2, native `document.startViewTransition`, Node test runner, Playwright/browser inspection.

**Spec:** User-provided Phase 2 prompt and `docs/superpowers/phase-2-animation-coverage.md`.

## Skill Research

- Existing and usable: `.github/skills/rust-tauri`, `systematic-debugging`, `test-driven-development`, `writing-plans`, `verification-before-completion`, and `webapp-testing`.
- Existing user-level `vercel-react-best-practices` (`C:\Users\moham\.agents\skills\vercel-react-best-practices`), maintained by Vercel, MIT licensed, listed on skills.sh with 901K installs. Use its rendering and rerender guidance; it requires no new package.
- Existing user-level `motion-foundations` (`C:\Users\moham\.agents\skills\motion-foundations`) is available, but its `motion/react` and Next.js SSR mandates do not fit this CSS/native-View-Transition architecture; do not apply those mandates or duplicate-install it.
- Reviewed Vercel's `vercel-react-view-transitions` skill from `vercel-labs/agent-skills` (MIT; skills.sh reports 192.5K installs, 34.1K repository stars, and passing security audits). It requires React 19.3+ outside Next.js and says React must own `startViewTransition`; this app uses React 19.1 and the native document API, so installing it would conflict with the current architecture. Not installed.
- Official references reviewed: React state preservation, React ViewTransition / `addTransitionType`, MDN `Document.startViewTransition`, and Microsoft WebView2 API/performance overview. The official React `<ViewTransition>` API is not available in the pinned React 19.1 dependency; no animation dependency or React upgrade is planned.

## Global Constraints

- Preserve existing account persistence, authentication, updater, installer, GPU detection, and Tauri single-instance safeguards.
- Do not terminate the active Fable process without the user's permission.
- Preserve the Phase 1 motion tokens and named main-content transition.
- Keep reduced/off/system-reduced motion behavior intact.
- Treat browser checks as browser evidence only; native verification remains a separate gate.
- Keep the full component inventory marked partial until every reachable interaction and native-required flow has evidence.

## Review Focus

- A rapid route change while a View Transition is active must leave the latest route visible and the shell nodes mounted.
- Reduced motion must skip View Transitions without removing immediate navigation feedback.
- A synchronous account-switch failure must clear pending state and retain the prior profile.
- A very fast successful account switch must not leave the selector stuck or commit stale account state.
- Responsive sidebar variables must match the Home reference at desktop, compact desktop, and mobile breakpoints.

---

### Task 1: Eliminate the Root Snapshot Flash

**Files:** `src/features/motion/foundation.css`, `tests/motion-foundation.test.mjs`.

- [x] Add a failing regression asserting the root snapshot does not animate while the named main-content snapshots still do.
- [x] Run the focused motion test and confirm it fails on the current default `::view-transition-*-root` animations.
- [x] Suppress only the default root snapshot animation; retain the existing named main-content entrance/exit and fallback behavior.
- [x] Re-run the focused test and exercise repeated Home/Library transitions in the browser while recording animation events and shell-node identity.

### Task 2: Make Sidebar Width Shared

**Files:** `src/fable-theme.css`, `tests/motion-foundation.test.mjs`, `docs/superpowers/phase-2-animation-coverage.md`.

- [x] Add a failing regression for the shared `.app-workspace` track using `var(--sidebar-width)` and no Home-only width override.
- [x] Record the current 88px desktop Home width and current 100px Library width from rendered DOM measurements.
- [x] Change the shared workspace track to use the existing `--sidebar-width`; remove only obsolete Home-specific track overrides that can still win at responsive breakpoints.
- [x] Verify Home, Library, Browse, Skins, and Downloads widths at 1366px, 1000px, 900px, and 500px in the browser; Settings was also checked at 1366px. Record that this is not native evidence.

### Task 3: Make Profile Switching Visible

**Files:** `src/features/accounts/profileSwitch.ts`, `src/App.tsx`, `src/components/layout/TopBar.tsx`, `tests/profile-switch.test.mjs`.

- [x] Add a failing test that pending state is published before the operation starts and before an asynchronous operation is awaited.
- [x] Replace the one-frame suppression path with synchronous pending publication; preserve the single-flight guard, commit-after-success, failure cleanup, and retry behavior.
- [x] Keep the account selector guarded by `aria-disabled` and its click handler while pending; leave unrelated controls enabled and preserve the fixed button geometry.
- [x] Test pending/success/failure/rapid-repeat/retry ordering and verify status CSS geometry in the browser. Native profile switching is still required and is not inferred from these tests.

### Task 4: Continue the Launcher-Wide Audit

**Files:** `docs/superpowers/phase-2-animation-coverage.md`, a new Phase 2 implementation report, and only the component/test files justified by the inventory.

- [ ] Reconcile the existing source counts with the current tree and update the status of the three critical fixes.
- [ ] Add route/state interaction rows and mark each as implemented, automated-test verified, browser verified, native verified, blocked, or not applicable.
- [x] Fix the Settings close path so focus returns to its opener before the exit backdrop becomes `aria-hidden`; add a focused regression and browser check.
- [ ] Continue one independently testable component/page slice at a time; do not label a page complete because its outer container animates.
- [ ] Record native blockers without modifying or bypassing the running instance/mutex.

### Task 5: Verification and Native Gate

- [x] Run focused tests after each slice, then `npm test` (348/348), `npx tsc --noEmit`, `npm run build`, and scoped/full `git diff --check`.
- [ ] Exercise the same Home/Library/Discovery rapid route paths in native Tauri repeatedly and inspect the account-switch indicator with two existing profiles.
- [ ] Capture actual native sidebar measurements for every route before marking sidebar consistency native verified.
- [ ] Leave Phase 2 **PARTIAL** while any required native or component-level evidence remains blocked or incomplete.