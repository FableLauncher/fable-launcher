# Phase 2 Launcher-Wide Animation Implementation Plan

> Native implementation in this Copilot session. No subagents will be used.

**Goal:** Apply a consistent, accessible animation system to every reachable Fable Launcher page and interactive surface, without changing layout, branding, behavior, or WebView2 configuration.

**Architecture:** Reuse the Phase 1 CSS motion tokens and add a lightweight presence hook for conditional mount/exit lifecycles. Use the browser View Transition API for page-content swaps with an immediate reduced-motion/unsupported fallback. Centralize existing transition timing through CSS variables and audit every discovered page/component against the companion coverage inventory.

**Tech Stack:** React 19, TypeScript, CSS, Tauri 2/WebView2, native View Transitions, Node test runner, Playwright/browser checks where available.

**Spec:** User-provided “Fable Launcher — Phase 2: Complete Launcher-Wide Animation Implementation”; discovery baseline: `docs/superpowers/phase-2-animation-coverage.md`.

## Global Constraints

- Preserve the existing dark visual identity, layout, branding, and component behavior.
- Reuse Phase 1 tokens and reduced-motion support; do not add unsupported GPU/WebView2 flags.
- Preserve the Skins two-column preview, model proportions, and single collection scroller.
- Do not invent progress, delay interactions, or animate layout dimensions.
- Do not add a dependency unless the existing React/CSS/View Transition architecture proves insufficient.
- Preserve keyboard, Escape, click-outside, focus, async cancellation, and account isolation behavior.

## Review Focus

- Rapid route changes: interrupted View Transitions skip safely and the latest route remains interactive.
- Dialog close while async work is busy: existing disabled/close guards remain authoritative and never animate away a required confirmation.
- Reduced motion enabled through OS, launcher `reducedMotion`, or `animationIntensity=off`: transforms are removed, opacity stays at or below 120 ms, and no presence element remains stuck.
- Portaled menus during scroll/resize: positioning and close behavior remain unchanged while presence classes animate.
- Skins preview/list updates: animation does not alter grid track sizing, canvas dimensions, or the shared scroll container.

---

### Task 1: Source Inventory and Baseline Audit

**Files:**
- Create: `docs/superpowers/phase-2-animation-coverage.md`
- Modify: none

- [x] Inventory all 10 page/view files and 40 TSX component files.
- [x] Count 23 shared Modal call sites, 9 AnchoredPopover call sites, 8 portals, 8 `role=dialog` declarations, 7 `role=menu` declarations, and 18 `aria-expanded` controls.
- [x] Mark `Accounts.tsx` as unmounted and the Servers case as having no current Sidebar item/caller; retain both in the coverage audit.
- [x] Record existing animations and which conditional surfaces currently unmount immediately.

### Task 2: Motion Lifecycle and Navigation Primitives

**Files:**
- Modify: `src/features/motion/tokens.ts`
- Create: `src/features/motion/useMotionPresence.ts`
- Create: `src/features/motion/viewTransitions.ts`
- Modify: `src/features/motion/foundation.css`
- Test: `tests/motion-foundation.test.mjs`

**Interfaces:**
- `useMotionPresence(open: boolean, duration?: MotionDuration): { isPresent: boolean; phase: "entering" | "entered" | "exiting" }`
- `transitionView(update: () => void): void` runs a View Transition when supported and motion is allowed; otherwise it runs `update()` immediately.

- [ ] Add failing tests for presence entry, exit completion, rapid reopen cancellation, zero-duration reduced/off behavior, and View Transition fallback/interruption.
- [x] Implement the hook with a ref-based timeout cleanup; it does not wrap or restructure caller DOM.
- [x] Implement route transition orchestration using `document.startViewTransition` and React `flushSync`, preserving the existing `main-content` element/scroll state.
- [x] Define old/new snapshot CSS using only opacity and transform; OS, launcher reduced/off, and unsupported-browser paths bypass snapshots.
- [x] Run focused Node tests and TypeScript checking.

### Task 3: Shared Overlay Presence

**Files:**
- Modify: `src/components/ui/Modal.tsx`
- Modify: `src/components/ui/AnchoredPopover.tsx`
- Modify: `src/components/ui/Dropdown.tsx`
- Modify: `src/components/layout/AccountPopover.tsx`
- Modify: `src/components/layout/NotificationCenter.tsx`
- Modify: `src/components/layout/AddAccountView.tsx`
- Modify: `src/components/layout/TopBar.tsx` only if profile content needs its own keyed transition.
- Test: relevant existing source tests plus motion foundation tests.

- [x] Cover shared Modal and AnchoredPopover call sites through their primitives; the nested icon picker portal now preserves the Modal exit.
- [x] Add opening and closing presence to the Dropdown primitive, AccountPopover, and NotificationCenter.
- [x] Make exiting shared/custom overlays inert and retain existing click-outside/Escape/focus-return handlers.
- [ ] Rerun focused tests and verify keyboard behavior in the native app.

### Task 4: Page, Dialog, Menu, and Disclosure Coverage

**Files:**
- Modify: `src/App.tsx`, `src/App.css`, `src/fable-theme.css`
- Modify only as needed: `src/pages/{Browse,Downloads,Home,InstanceDetail,Instances,Settings,Servers,Skins,MinecraftConsole}.tsx`
- Modify only as needed: `src/components/{content,home,instances,layout,settings,skins}/**/*.tsx`
- Test: `tests/motion-foundation.test.mjs` and existing focused page tests.

- [x] Route all `activePage` mutations through `transitionView`, including Instance Details back navigation; preserve the existing main-content host and direct-child structure.
- [ ] Cover existing disclosure controls: Saved/Default Skins, Library groups, Instance action submenus, export tree, and instance creation options.
- [ ] Cover custom portal surfaces not backed by shared primitives: game-version picker, skin model editor/menu, instance-settings dialog, and any additional portal found in the inventory.
- [ ] Centralize generic button/card/input/tab/focus feedback durations through Phase 1 tokens; remove duplicated timing values only in rules that are being adapted.
- [ ] Animate real loading/empty/error state transitions across Home, Browse, Instances, InstanceDetail, Settings, Skins/Capes, ProjectDetails, imports, and JavaManager without fabricating progress.
- [x] Preserve the Skins preview aspect/track sizing and existing collection scroller; automated layout tests remain green.
- [ ] Update each coverage row with implemented/tested evidence or a specific not-applicable/block reason.

**Browse slice completed:** content-type button feedback now uses the shared control timing token; mounted Browse result grids, search status, empty states and latest-update messages use an opacity/transform entrance. The focused UI test and a live Modpacks→Mods plus `sodium` search check passed. Browse filters, sorting, list/grid changes, card details, install outcomes and per-category coverage remain incomplete.

**Shared content-entry slice completed:** the keyframe now lives in `foundation.css` and is reused for Browse result replacement, Library card/row mounts, Instance Details tab sections, keyed Settings category content, and Home top-download cards. A live browser pass verified Settings category replacement, Browse search with Forge filter and Followers sort, and Homes/carousel navigation. Library card runtime remains blocked by the browser's empty fixture; all five page areas remain partial pending broader interaction coverage and native Tauri checks.

**Installed content and Downloads slices completed:** Instance Details content rows and their loading/empty/error states now enter with the shared keyframe. Downloads uses shared timing for actual percentage updates, new queue/empty states, and status color changes. Focused source tests pass; live instance/job interactions still require a Tauri fixture.

**Project Details slice completed:** the Browse project detail view, its conditional content/status states, and its section-tab feedback now use shared motion tokens. The focused source test passes; real project selection, detail tabs, and installation were not exercised in the native window.

**Nested Browse detail navigation verified:** opening a project and returning to Browse both use `transitionView`; the browser recorded one shared transition per action and one Project Details page instance. Gallery content entry also ran. Installation was not attempted; Home carousel advance is blocked by a one-item fixture.

**Skins selection/preview slice completed:** saved/default card state uses shared control timing; the current skinview3d canvas fades after `loadSkin` resolves, without remounting the viewer or changing the camera. The browser confirmed stable canvas dimensions and the fade itself, but has no account, so a real skin-to-skin application remains blocked.

**Instance export-tree disclosure completed for source behavior:** recursive child groups retain presence during collapse, become inert while exiting, and animate their grid track with the shared fast token. The recursive row hierarchy is preserved; native expansion/collapse verification still requires a safely interactable instance fixture.

**Instance Details data states completed:** file/world rows and loading/empty/error states use the shared entry keyframe. Live verification remains blocked by the lack of a Tauri instance fixture.

### Task 5: Complete Coverage and Verification

**Files:**
- Modify: `docs/superpowers/phase-2-animation-coverage.md`
- Modify: relevant tests only.

- [ ] Run focused motion and UI tests, `npx tsc --noEmit`, `npm test`, `npm run build`, `git diff --check`, and scoped formatting checks.
- [ ] Exercise every page route and representative shared overlay in the actual Tauri app where runtime tools allow; test fast open/close, Escape, outside click, keyboard focus, and content scroll.
- [ ] Exercise the full coverage inventory under normal, reduced, and off motion settings.
- [ ] Record tested/not-tested coverage separately; do not count a shared class as evidence that an owning component lifecycle works.
- [ ] Mark Phase 2 COMPLETE only if every reachable interface is tested and all existing behaviors remain intact; otherwise report PARTIAL with the exact remaining surfaces.
