# Phase 2 Critical Fix Report (2026-11-16)

**Overall status: PARTIAL.** The three reported code paths were corrected and browser/automated checks pass. Native Tauri verification and the broader component-by-component interaction audit are still outstanding.

## Skill Research

| Skill/resource | Source and installation | Decision |
| --- | --- | --- |
| Rust/Tauri, systematic debugging, TDD, planning, verification, browser testing | Existing workspace skills under `.github/skills/`; their instructions are available to Copilot in this workspace | Loaded and used where applicable; no duplicate install |
| Vercel React Best Practices | `vercel-labs/agent-skills`; MIT; existing user installation at `C:\Users\moham\.agents\skills\vercel-react-best-practices`; skills.sh listed about 901K installs | Selected for React rendering/rerender checks; already available to Copilot, so not copied again |
| Motion Foundations | Existing user installation at `C:\Users\moham\.agents\skills\motion-foundations` | Reviewed, but its mandatory `motion/react` and Next.js SSR assumptions conflict with this app's existing CSS/native View Transition foundation; not applied or duplicated |
| React View Transitions | `vercel-labs/agent-skills`, MIT; skills.sh listed about 192.5K installs, 34.1K repository stars, and passing security audits | Reviewed and not installed: it requires React 19.3+ outside Next.js and directs React to own `startViewTransition`; this app pins React 19.1 and uses the native document API. Installing it would give conflicting implementation instructions. |
| Official references | React state preservation / ViewTransition / `addTransitionType`; MDN `Document.startViewTransition`; Microsoft WebView2 API overview | Confirmed component identity behavior, browser root-vs-element snapshots, React API version mismatch, and available WebView2 debugging surfaces. No dependency or React upgrade was introduced. |

No new skill was installed: the relevant compatible skills were already available in Copilot, while the closest new View Transition skill conflicts with the pinned React version and current architecture.

## Root Causes and Fixes

**Navigation flicker:** `LauncherApp`, `.topbar`, `.sidebar`, `.app-workspace`, and `.main-content` remain the same DOM nodes during route changes. The browser was running its default `root` snapshot cross-fade in parallel with the named `fable-main-content` transition. Root snapshot animations are now disabled; the existing tokenized main-content entrance/exit remains. Library is not a separate shell or remount path. A Library-specific frequency difference could not be reproduced with the empty browser instance fixture; the native report remains unverified.

**Profile status:** `createProfileSwitchRunner` scheduled the pending signal for the next animation frame and suppressed it if `select_account` resolved first. The prior native record observed exactly that fast path. Pending now publishes synchronously before invoking the account operation, with single-flight protection and cleanup retained in `finally`. Account state still updates only after Tauri succeeds, failures retain existing toast handling, and only the account selector is marked busy/guarded.

**Sidebar width:** The shared workspace used a fixed 100px track; Home overrode it with `--sidebar-width` (88px on desktop). The shared track now uses `var(--sidebar-width)` and stale Home-only grid tracks were removed. The token remains responsive: 88px desktop, 82px compact desktop, 72px narrower desktop, and 54px at small widths.

**Settings focus:** The close path restored focus only after its exit timer, while setting `aria-hidden` immediately. Focus now returns to the opener before the exit phase; a blur fallback handles a removed opener.

## Automated Verification

- `npm test`: **348/348 passed**.
- `node --test tests/motion-foundation.test.mjs`: **23/23 passed**.
- `node --test tests/profile-switch.test.mjs`: **8/8 passed**.
- Focused Settings focus-order regression: passed.
- `npx tsc --noEmit`: passed.
- `npm run build`: passed. Vite emitted the existing >500kB chunk advisory.
- `git diff --check`: no whitespace errors; it emitted existing LF/CRLF warnings for `src-tauri/Cargo.lock` and `src-tauri/src/lib.rs`.

### Continuation Verification (2026-11-16)

- Re-ran the prior focused export-tree test command: **1/1 passed**; its earlier exit code 1 was not reproducible.
- Fresh `npm test`: **348/348 passed**.
- Fresh `npm run build`: passed, including TypeScript; Vite retained the existing large-chunk advisory.
- `cargo test --manifest-path src-tauri/Cargo.toml --no-default-features --lib`: **372 passed, 0 failed, 1 ignored**. Cargo reported two existing dead-code warnings in `src/instances/import.rs` (`safe_candidate_directory` and `import_library_candidate`).
- Fresh `git diff --check`: no whitespace errors; the existing LF/CRLF notices remain for `src-tauri/Cargo.lock` and `src-tauri/src/lib.rs`.

### Full-Screen Profile Loading Overlay (2026-11-16)

- Replaced the small inline account-selector status as the primary switching experience with a centered full-screen modal overlay. The app shell remains mounted, blurred and darkened underneath, and inert while the overlay is present.
- The real `select_account` operation starts alongside a 2,000ms minimum-visible timer. The overlay clears only after both complete. Slow operations remain visible; failures wait out the same minimum, preserve the old account state, and use the existing error toast.
- The existing single-flight runner prevents concurrent switches. Abort cleanup clears the minimum timer and suppresses stale React state updates. Reduced motion stops the spinner and shortens visual transitions without hiding the status message.
- The previous missing status was initially caused by pending publication being deferred to `requestAnimationFrame`; after that timing defect was corrected, the remaining UI still offered only the small TopBar indicator. The full-screen overlay now consumes the same real pending state.
- Focused profile suite: **12/12 passed**. Fresh `npm test`: **352/352 passed**. `npm run build` passed, including TypeScript; Vite retained the existing large-chunk advisory. Touched-file TypeScript diagnostics reported no errors. `git diff --check` reported no whitespace errors, with the existing Cargo lock/lib line-ending notices.
- Native Tauri: the app built and launched, and a real switch from `Notlitz_Dark` to `YellowGaming07` completed. My capture was 11.2 seconds after selection and showed the post-switch screen, not the transient overlay. The user manually tested the native full-screen experience and confirmed it works. Native slow-switch and failure scenarios were not independently tested.
- The Cargo dev runner was interrupted at the user's request; a follow-up check showed the launcher child still running in the system tray due to close-to-tray behavior. It was not force-terminated.

## Browser Verification

Browser-only checks used the shared Vite page and temporarily hid startup/onboarding overlays so the underlying React UI could be exercised. Twenty-four route changes across Home, Library, Browse, Downloads, and Skins at 1366, 1000, 900, and 500px kept shell node identities stable. No root-snapshot animations fired; named main-content transitions remained active.

| Viewport | Home | Library | Browse | Downloads | Skins | Main content x | Horizontal overflow |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1366 | 88px | 88px | 88px | 88px | 88px | 102px | No |
| 1000 | 82px | 82px | 82px | 82px | 82px | 96px | No |
| 900 | 72px | 72px | 72px | 72px | 72px | 86px | No |
| 500 | 54px | 54px | 54px | 54px | 54px | 66px | No |

Settings opened and closed in the browser at 1366px; the workspace remained 88px and Escape returned focus to the Settings sidebar button before the backdrop became hidden. The earlier inline profile-status styling check has been superseded; no browser interaction test was run for the new overlay. These results are not native evidence.

## Native Verification and Remaining Work

The user selected the app's supported tray Quit action, allowing a fresh `npm run tauri dev` launch. The native app compiled and opened. Actual Tauri screenshots were visually inspected on Home, Library, Discovery, Skins, and an Instance Details view; the shared rail and content boundary appeared consistent across the captured routes. This was visual inspection only: exact native computed sidebar widths were not available through WebView2 UI Automation, and no pixel-based dimension measurement was completed.

Native navigation was exercised across Home, Library, Discovery, and Skins, but not through a sufficiently repeated rapid-navigation sequence to establish that the intermittent flicker is eliminated. No flicker was noticed in the limited captured route changes. Downloads and Settings were not reached in this interrupted native session.

An actual switch from the Microsoft profile to the existing `Notlitz_Dark` Offline profile succeeded, and the selector subsequently showed that profile active. The capture occurred after completion, so the transient `Switching profile...` label was not visually observed. Pending-state visibility, disabled profile choices, unrelated-control usability during the operation, and failure handling therefore remain unverified in native Tauri.

During native UI interaction, an unintended Minecraft launch was triggered. Its Java process exited with code 1 and the associated console window closed. At the user's request, the native test session was stopped; a final read-only process check found no Fable Launcher, Cargo dev runner, or Minecraft Java process remaining. No forced process termination or mutex bypass was used.

Native route repetition, exact native sidebar measurements across all pages and window sizes, independent capture/timing of the profile overlay, slow/failure profile switches, Downloads progress/cancellation, skin application, Settings focus/controls, and lower-end hardware performance remain outstanding. The user reports that the native overlay works, but the assistant did not independently capture its pending frame. Phase 2 is **PARTIAL**.

The existing coverage inventory still contains many unverified component interactions: real Library instances, nested Instance Details, download progress/cancellation, saved skin application, account-backed content, all Settings controls, dialogs and menus, reduced-motion behavior across each component, separate Minecraft Console window behavior, and lower-end hardware performance. Phase 2 remains **PARTIAL** until those are individually covered and the native requirements are completed.
