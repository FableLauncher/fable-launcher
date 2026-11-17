# Phase 2 UI Animation Coverage Inventory

> Source audit snapshot: 2026-11-15. Counts below are source-file or JSX call-site counts, not runtime instance totals. Status is tracked after implementation.

## Page and View Files

| Source | Reachability in current code | Animation coverage target | Status |
| --- | --- | --- | --- |
| `src/pages/Home.tsx` | Main sidebar route | Route transition, featured carousel, dynamic top-download cards, loading and error states | Partial; screenshot refinement removed the unused QuickActions section; carousel and card interactions were browser-tested, but native and async states remain open |
| `src/pages/Instances.tsx` | Main sidebar Library route | Route transition, filters/sort/groups popovers, group accordions, cards, empty/loading states | Partial; new instance cards/rows enter with shared content motion; no instances were available for runtime card verification |
| `src/pages/InstanceDetail.tsx` | Nested view from Instances | View transition, tabs/subpages, file tree, action dialogs, progress/error states | Partial; five tabs retain tokenized feedback and mounted section/content rows use shared enter motion; runtime view needs a real instance |
| `src/pages/Browse.tsx` | Main sidebar route and instance-context variant | Route transition, project detail, filters, install dialog, loading/results/progress | Partial; category, search, Forge filter, Followers sort, and project-detail open/back were browser exercised; view mode, card hover/focus, install, and outcomes remain incomplete |
| `src/pages/Downloads.tsx` | Main sidebar route | Route transition, queue status/progress, retry/remove and empty states | Partial; real progress timing is tokenized, queue/empty state mounts and status colors animate; runtime jobs not exercised |
| `src/pages/Skins.tsx` | Main sidebar route | Saved/Default accordions, selection, import/manage menus, preview and loading states; preserve two columns/model aspect/single list scroll | Partial; accordions, context/model-editor exits, and card selection timing use shared motion; preview fades after actual texture load but real selection requires a Tauri account fixture |
| `src/pages/Servers.tsx` | `renderPage` case and `NavKey`, but no current Sidebar item or `setActivePage("servers")` caller found | Route transition and its existing interactive/loading states if reachable | Pending |
| `src/pages/Settings.tsx` | Global dialog opened from Sidebar, not a standalone route | Backdrop/dialog enter/exit, category/search/content replacement, controls and validation states | Partial; open/close regression fixed; keyed category content now animates and was browser-verified for Java & Memory |
| `src/pages/MinecraftConsole.tsx` | Separate Tauri window selected by `src/main.tsx` label | Console initialization/output/progress and latest-output controls | Pending |
| `src/pages/Accounts.tsx` | File exists but is not imported or mounted by the current application | Audit only; do not animate unreachable UI unless a live route is found | Not mounted |

## Shared Component Files

| Area | Source components discovered | Required coverage | Status |
| --- | --- | --- | --- |
| UI primitives (8) | `Button`, `Card`, `Toggle`, `SearchBar`, `Modal`, `Dropdown`, `AnchoredPopover`, `Toast` | Press/hover/focus/selected/disabled feedback; shared modal/menu/toast presence | Pending |
| Layout and account (12) | `TopBar`, `Sidebar`, `PageContainer`, `AccountPopover`, `AddAccountView`, `OfflineProfileDialog`, `NotificationCenter`, `BetaWarningDialog`, `StartupScreen`, `ComingSoonPanel`, `ProfileAvatar`, `MinecraftSkinHead` | Navigation/toolbar feedback, account/profile change, dialogs/panels, startup and empty-state transitions | Pending |
| Instance surfaces (9) | `InstanceBrowser`, `InstanceCard`, `InstanceActionMenu`, `InstanceContentView`, `InstanceDialogs`, `InstanceImportDialog`, `InstanceSettingsView`, `InstanceIconImage`, `LibraryGroupSection` | Menus/submenus, dialogs, group expansion, selection, loading/progress and error states | Pending |
| Content surfaces (2) | `ProjectDetails`, `MarkdownContent` | Detail section/tab/content replacement; links and media remain non-disruptive | Partial; Project Details view, tabs, and conditional content now use shared motion; details/install runtime remains untested |
| Home surfaces (3) | `Hero`, `QuickActions`, `LatestUpdates` | Featured carousel and asynchronous content/loading changes | Partial; `QuickActions` remains in source but is not mounted by the current Home page |
| Settings surfaces (1) | `JavaManager` | Runtime install/progress/status, source selection, notices/errors | Pending |
| Skin surfaces (5) | `SkinThumbnail`, `SkinPreview`, `SkinLibraryCard`, `MosaicaryBrowser`, `CapeLibrarySection` | Selection, model menus, catalogue/loading/progress; retain preview geometry and all existing card distinctions | Pending |

**Total component source files inspected:** 40. This is a count of TSX component files from `src/components`, not a claim that every file is independently interactive.

## Overlay and Expandable Call-Site Counts

| Surface | Count in source | Notes | Status |
| --- | ---: | --- | --- |
| Shared `<Modal>` call sites | 23 | Includes confirmation, import, settings-related and specialized dialogs; one shared implementation can cover most | Pending |
| `<AnchoredPopover>` call sites | 9 | Library sort/group/filter, instance action/sort/filter/context and group membership popovers | Pending |
| `createPortal` call sites | 8 | Includes account, Settings, preview/menu, and instance-specific overlays | Pending |
| `role="dialog"` declarations | 8 | Includes custom dialogs in addition to shared Modal | Pending |
| `role="menu"` declarations | 7 | Includes action menus and context menus | Pending |
| `aria-expanded={...}` controls | 18 | Menu, category, accordion, and disclosure state controls | Pending |

## Existing Motion Found During Audit

- Phase 1 tokens are in `src/features/motion/tokens.ts` and `foundation.css`; they were imported globally by `App.tsx`, but no UI component consumed the reusable transition class/helper.
- `App.css` contains existing toast and notification entrance animations, button/card transitions, spinner/skeleton animations, and reduced-motion rules.
- `src/fable-theme.css` contains existing account popover, Settings, and Instance Settings entrance/exit animations, plus many independent fixed transition durations.
- Generic `Modal`, `Dropdown`, and `AnchoredPopover` unmount immediately on close, so their current CSS cannot provide a real exit animation.
- Account popover, notification panel, Skin context/model menus, and create-version popover also unmount conditionally.
- Saved/Default Skins use a content-grid accordion and must retain the existing preview, column sizing, and single collection scroll container.

## Phase 2 Checkpoint (2026-11-15): PARTIAL

| Area | Discovered | Checkpoint status | Evidence and remaining work |
| --- | ---: | --- | --- |
| Page/view files | 9 | Implemented but not yet fully tested | Main route changes use View Transitions; Instance Details back is covered too. Browser reports native View Transition support, but route click-through is blocked by the Tauri startup overlay. |
| Shared Modal call sites | 23 | Implemented but not yet tested | Shared Modal retains an inert exit surface; the nested instance icon picker portal now remains mounted for that exit. Exercise every dialog action/focus path in Tauri. |
| AnchoredPopover call sites | 9 | Implemented but not yet tested | Shared primitive handles enter/exit and retains existing placement, Escape, and outside-click listeners. Runtime interaction coverage remains open. |
| Portal surfaces | 8 | Partially covered | Account, notifications, Add Account, instance version/icon pickers, skin model editor, skin card menu, Settings, and Instance Settings were located; several use existing custom close CSS and still need behavior verification. |
| Semantic menus | 7 | Partially covered | Menus backed by AnchoredPopover inherit its presence lifecycle; the Saved Skin context menu now has an inert exit. Verify keyboard and rapid-toggle behavior in the native app. |
| Expandable controls | 18 | Partially covered | Saved/Default Skins retain their grid-row expansion and now use motion tokens. Library groups, create options, and the instance group submenu have presence states; the remaining disclosure controls and true collapse geometry still need audit. |
| Component source files | 40 | Pending full sweep | Shared control timing is tokenized, but page-specific hover, focus, selection, loading, and asynchronous states have not all been verified. |

### Verified at This Checkpoint

- Route-transition helper tests cover unsupported browsers, OS reduced motion, launcher `reducedMotion`, and interrupted transitions.
- Shared motion and overlay regression tests pass; the full project suite passes 321/321 and `npm run build` succeeds.
- Browser CSS inspection confirms View Transition support and that OS reduced motion sets transform duration and movement distance to zero.
- Skins tests pass 41/41, including the two-column preview and single collection-scroll constraints.

### Still Open

- Browser interaction checks used only disposable DOM changes to remove startup/account overlays after they blocked clicks; application source and updater behavior were not bypassed. PID 18264 is the Fable debug executable, parented by an existing `node ... scripts/run-tauri.mjs dev` / Cargo run. Its Fable window is minimized, UI Automation exposes no descendants, and it has no listening debug endpoint. The process was left untouched; native interaction testing remains blocked.
- Loading, progress, error, and cancellation transitions across Home, Browse, Downloads, Instances, InstanceDetail, Settings, Skins/Capes, ProjectDetails, imports, and JavaManager have not received a complete per-state audit.
- Remaining `aria-expanded` controls and the 40 component files need individual behavior review; a shared class or existing CSS transition is not evidence that each lifecycle works.
- Native Tauri verification was attempted with the existing Vite server and unchanged updater configuration. Cargo could not replace `src-tauri/target/debug/fable-launcher.exe` because running Fable process PID 18264 holds it. That process was left untouched; native-window behavior remains blocked.
- Lower-end hardware CPU/GPU behavior and the separate Minecraft Console window were not measured in this environment.
- `Accounts.tsx` remains unmounted and is Not applicable unless a live route is found. `Servers.tsx` has a render case but no current navigation caller; keep it out of reachable-page totals unless that changes.

### Latest Continuation Verification

- Full project suite: 334/334 passed.
- `npm run build`: succeeded; Vite retained its existing large-chunk advisory.
- `git diff --check`: passed with existing line-ending warnings only.
- TypeScript diagnostics: no errors in touched application files.

## Browse Interaction Checkpoint (2026-11-15): PARTIAL

| Interaction | Discovered | Implementation at checkpoint | Verification |
| --- | ---: | --- | --- |
| Content-type tabs | 6 tabs | Selected-state color/background feedback uses `--transition-control`; Browse result grids animate their mount after the search controller replaces results. | Browser switched Modpacks to Mods; motion CSS test passes. Other five switches not individually exercised. |
| Search | 1 query input; conditional searching, empty, error and result states | Search status, result grids, empty states and latest-update messages use a token-driven opacity/transform entrance. Existing controller still debounces and cancels stale requests. | Browser submitted `sodium`; observed Searching status and 24 returned cards. Automated controller tests pass. |
| Filters | 5 conditional/select controls: game version, loader, category, environment, sort | Filter changes flow through the same controller and result-state mount animation. | Browser verified Forge and Followers; automated facet/sort behavior tests pass. Other controls need individual coverage. |
| Result layout | 2 controls: list/grid | Existing layout changes remain intact; no layout-dimension animation added. | Not tested in browser during this checkpoint. |
| Result cards | Shared `renderProjectCards` produces result and latest-updated cards | Grid entrance communicates replacement; card hover/focus and detail-opening states are not individually covered here. | Browser confirmed result cards render after search; hover/focus, selection and details still need tests. |
| Details and install | ProjectDetails plus shared install modal and queue actions | Existing shared modal lifecycle applies to the install dialog; ProjectDetails and install status updates remain uncovered by this slice. | Not manually verified here. |

This checkpoint does not complete Browse. It records only the category/search result-mount behavior verified in this slice; filters, sort, view-mode changes, card interactions, details, installation and asynchronous outcome states remain open.

## Page Interaction Checkpoint (2026-11-15): PARTIAL

| Page area | Discovered interactions | Implemented at checkpoint | Verified |
| --- | --- | --- | --- |
| Home | Featured carousel slide selection/auto-advance, featured asynchronous content, top-download result cards and loading/error states | Carousel content retains its existing slide key and subtle entrance, now timed by motion tokens; newly mounted top-download cards use shared content-entry motion. The unused quick-action section remains removed. | Browser verified carousel advance/restore and Top Downloads detail navigation in the shared Vite page. Native and async state transitions remain unverified. |
| Library | Sort/group/filter/search, 3 card display variants, groups/ungrouped, card actions and empty state | New grid tiles, instance cards, and compact rows use shared content-entry motion; group expansion and shared popovers remain as documented above. | Source test passes. Runtime Library has zero instances, so actual card appearance could not be exercised. |
| Instance Details | 5 sections: Content, Files, Worlds, Logs, Share; each section has additional controls and asynchronous states | Conditional section content, file/world rows, loading/empty/error states, and export-tree child groups use shared motion. Export-tree exit remains present/inert while its grid track collapses. | Source regressions pass; native view is blocked because the existing Fable process is minimized and not safely interactable here. |
| Installed content within Details | 6 content categories, search, sort, filter, selection, enable/disable, update/remove actions | Newly mounted content rows and loading/empty/error states use shared content-entry motion; existing search/filter semantics are unchanged. | Source regression passes; no real instance fixture was available for a browser interaction run. |
| Settings | 11 categories, search, Save/Cancel/Reset, Java source/runtime controls, toggles, selects and forms | Keyed category scroll panel uses shared content-entry motion; Settings open/close lifecycle and reduced motion were fixed in the preceding checkpoint. | Browser verified one panel entrance on Java & Memory; its heading/content changed while the outer dialog remained mounted. Remaining categories and controls are not all individually tested. |
| Downloads | 3 queue sections: Active, Completed, Failed; each job has real progress/status and cancel/retry/remove actions | Progress width uses shared normal timing; queue items and empty state use shared content-entry motion; status badge colors use control timing. | Source regression passes; live queue progress/cancel/failure not tested because browser has no Tauri installation jobs. |
| Project Details | Overview, Gallery, Versions, Changelog, and conditional Install content; project open/close and install actions | Page and conditional content/status mounts use shared content-entry motion; tab controls use the shared control timing; Browse open/back uses the shared View Transition coordinator. | Browser confirmed one project detail root, shared transition calls on open/back, page/content entrance, and Gallery tab replacement. Install flow remains untested. |
| Skin selection and preview | Saved/Default skin cards, active/selected markers, model preview canvas and orbit controls | Card selection feedback uses shared control timing; existing SkinViewer canvas fades only after the actual skin texture load resolves, without replacing the viewer. | Source test and canvas dimensions/animation checked; true skin-to-skin selection is blocked by the browser's required no-account state. |

### Shared Content Motion Addition

- `fable-content-enter` is centralized in `src/features/motion/foundation.css` and uses only opacity and transform with the shared movement token. Browse, Library, Instance Details, Settings, and Home consume it for newly mounted content.
- Downloads now also consumes the shared entry motion for job and empty-state mounts; its progress width remains driven by the actual queue percentage and transitions through motion tokens.
- Project Details now uses shared motion for its page and conditional content/status states; tab feedback uses the existing control token.
- Skin card selection uses shared control timing; the existing player canvas fades after texture application while preserving renderer/camera state.
- Instance export-tree child groups use shared enter/exit presence, remain inert during collapse, and preserve the recursive row hierarchy.
- Reduced/off settings inherit the foundation's current duration and zero-distance tokens; no page-specific timing or layout animation was added for these slices.
- The five slices above are partial coverage, not page completion. Search/filter result states, cards, tabs, buttons, async outcomes, and nested interactions still require individual coverage and testing.

## Continuation Validation (2026-11-15): PARTIAL

- Export-tree regression tests had stale source-shape assertions after the implementation changed to an early-return presence wrapper. Updated those assertions; both focused export-tree tests pass. No export-tree production behavior changed in this continuation.
- Fixed a Library keyboard interaction bug: Enter/Space events from nested controls no longer trigger parent-card navigation in compact and standard cards. The focused regression passes; it checks the component handler source and is not native runtime evidence.
- Automated verification: `npm test` passes 336/336; `npm run build` passes, including `tsc`; Vite retains its existing large-chunk advisory; `git diff --check` passes with the noted CRLF warnings.
- Process investigation confirmed PID 18264 is `src-tauri/target/debug/fable-launcher.exe`, parented by the active Cargo dev run and still responding. It was not terminated or interacted with.
- Native isolation attempt: a separate Cargo target compiled successfully in `%TEMP%` with a distinct Tauri identifier and the existing Vite server. The test executable exited in setup because the named Win32 mutex `FableLauncherManual` was already held by PID 18264. No test app remains running. The startup mutex was not modified or bypassed.
- Browser-only manual check on the shared Vite page: switched Modpacks/Mods; searching `sodium` returned HTTP 200 and 110 results; Follows sort, Fabric loader, Client environment, Optimization category, and a `1.21.1` version facet changed the actual request facets, settling to 29 results. The browser had no account and no native version metadata (its datalist was empty); Home was restored afterward. This does not count as native evidence.
- Native interactions and real-data flows remain unverified: Library instance selection/details, Downloads progress/cancellation, skin application/preview, export-tree expansion/collapse in a native window, and the complete Discovery interaction set. Existing browser checks remain browser-only and do not satisfy these native requirements.

## Completion Rule

Every source row must be marked `Implemented and tested`, `Not applicable` with technical reason, or `Blocked` with reason. A shared class by itself does not count: verify that the owning component's actual open/close or state-change path enters and exits correctly, including rapid toggles and reduced motion. Report runtime checks that require a native Tauri window separately from browser-based checks.

## Critical Stability Checkpoint (2026-11-16): PARTIAL

| Issue | Root cause and implementation | Automated evidence | Browser evidence | Native evidence / remaining work |
| --- | --- | --- | --- | --- |
| Full-window navigation flicker | The shared shell remained mounted; `document.startViewTransition` animated both the browser's default `root` snapshot and the named `fable-main-content` snapshot. The root pseudo-elements are now static while the existing main-content transition remains. No Library-only shell remount branch was found. | `tests/motion-foundation.test.mjs` verifies root animation is disabled and named main enter/exit remain. | Instrumented repeated Home, Library, Browse, Downloads, and Skins navigation at four widths. Top bar, sidebar, workspace, and main host identities stayed stable; no root snapshot animation fired. The empty browser Library fixture means the report that Library feels more frequent with real instances is not reproduced here. | Native screenshots showed Home, Library, Discovery, and Skins with a populated Library. No flicker was noticed during these limited route changes, but repeated rapid navigation was not performed, so elimination is not established. |
| Sidebar width differs by page | The final shared `.app-workspace` rule used a 100px track while Home overrode it with `--sidebar-width` (88px at desktop). Legacy Home-only track declarations were removed; all routes now use the shared responsive token. | `tests/motion-foundation.test.mjs` asserts the token-backed common grid and absence of Home-only track rules. | Measured Home, Library, Browse, Downloads, and Skins at 1366px (88px), 1000px (82px), 900px (72px), and 500px (54px). Each route matched the Home width at the same viewport; main-content x positions were stable and no horizontal overflow appeared. Settings modal open/close retained 88px at 1366px. | Native screenshots visually showed the shared rail on Home, Library, Discovery, and Skins with the content boundary appearing stable. Exact native pixel/computed widths, other routes, and maximized/restored comparisons were not measured. |
| Profile-switch loading experience | Pending is published synchronously, but the prior UI still showed only a small TopBar status. The selector now closes and the persistent shell becomes inert behind a full-window blurred/dimmed modal. The real Tauri account selection and 2,000ms minimum-visible timer run together; dismissal waits for both. Failure preserves the previous profile and uses the existing error toast. | `tests/profile-switch.test.mjs`: 12 tests cover modal/overlay wiring, close-before-select, concurrent timer/operation start, fast/slow controlled completion, failure cleanup, single-flight selection, unmount abort, and reduced motion. Full suite: 352/352. | No browser interaction run was performed for this new full-screen overlay. Earlier browser measurements apply only to the sidebar. | Native switch from `Notlitz_Dark` to `YellowGaming07` completed and showed the new profile active. My capture was 11.2 seconds after selection, after the overlay exited. The user manually tested the native full-screen experience and confirmed it works. Native slow/failure cases were not tested. |
| Settings exit focus | Settings restored focus only after its exit timer, but hid the backdrop from assistive technology immediately. Focus now returns to the opener before the exit state applies `aria-hidden`, with a blur fallback if the opener was removed. | `tests/settings.test.mjs` verifies the close-path order. | Escape restored focus to the Settings sidebar button before the backdrop completed exit; the exiting backdrop no longer contained focus. | Not verified in native Tauri. |

### Browser Sidebar Measurements

These are browser-preview measurements only; they do not satisfy the native verification requirement.

| Viewport width | Home | Library | Browse | Downloads | Skins | Main content x | Horizontal overflow |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1366 | 88px | 88px | 88px | 88px | 88px | 102px | No |
| 1000 | 82px | 82px | 82px | 82px | 82px | 96px | No |
| 900 | 72px | 72px | 72px | 72px | 72px | 86px | No |
| 500 | 54px | 54px | 54px | 54px | 54px | 66px | No |

### Remaining Critical Blockers

The latest Cargo dev runner was interrupted at the user's request, but its launcher child remained alive in the tray because close-to-tray is enabled; it was not force-terminated. An unintended Minecraft launch from an earlier verification session exited with code 1. Native repeated-navigation/flicker testing, exact sidebar dimensions, independent capture/timing of the profile overlay, slow/failure profile switches, Downloads and Settings interactions, and maximized/restored sizing remain `Not verified`. See the [2026-11-16 Phase 2 critical fix report](phase-2-implementation-report-2026-11-16.md) for the details and current PARTIAL status.

See the [2026-11-16 Phase 2 critical fix report](phase-2-implementation-report-2026-11-16.md) for skill research, verification details, and the complete list of remaining native blockers.
