# Global Dropdown System Repair Implementation Plan

> **For agentic workers:** Implement natively task by task. Keep each change scoped and run its focused check before continuing.

**Goal:** Give every application-owned dropdown one reliable anchored positioning and Void Black visual foundation, preserve each control's behavior, display authentic provider logos, and prevent instance icons from cropping or stretching.

**Architecture:** Keep `AnchoredPopover` as the shared portal/focus-dismiss boundary and move placement to Floating UI's DOM middleware with fixed strategy, automatic updates, and viewport collision handling. Add a reusable accessible anchored select for existing native selectors and route custom searchable/context popups through the same foundation. Keep specialized content and callbacks, while centralizing surface/item tokens.

**Tech Stack:** React 19, TypeScript, Floating UI DOM, existing CSS tokens, Node test runner.

**Spec:** User request in the 2026-11-16 conversation, “Global Dropdown System Repair & Instance Icon Aspect Ratio Fix.”

## Global Constraints

- Do not modify the top-right profile dropdown or its CSS, component, positioning, animation, or behavior.
- Do not redesign modal dialogs; shared anchored selectors inside dialogs may portal above them without changing dialog structure.
- Preserve native operating-system pickers, tooltips, tabs, segmented controls, toggles, and unrelated overlays.
- Preserve selector values, callbacks, filtering, sorting, disabled states, and existing menu actions.
- Use original official provider logos without recoloring or stretching.
- Do not launch Tauri or perform manual screenshot testing.

## Inventory

| Component / page | Classification | Action |
|---|---|---|
| `Instances.tsx` sort, group, and filter popovers | In-scope anchored selectors | Keep content; route through shared positioning and surface |
| `InstanceActionMenu.tsx` on Library tiles, rows, and cards | In-scope context menus and group submenu | Keep actions; shared position, dismissal, and visual surface |
| `LibraryGroupSection.tsx` membership menu | In-scope anchored selector | Keep membership behavior; shared foundation |
| `InstanceContentView.tsx` sort, filter, and row actions | In-scope anchored selectors and context menu | Keep semantics and callbacks; shared foundation |
| `InstanceDialogs.tsx` version picker and native loader/Java selectors | In-scope selectors | Move anchored popover/select behavior only; preserve dialog shell and native file picker |
| `Browse.tsx` provider, loader, category, environment, sort, world, and version autocomplete | In-scope selectors / combobox | Shared anchored controls; retain Modrinth functionality and mark CurseForge unavailable |
| `ProjectDetails.tsx` loader, Minecraft version, and channel filters | In-scope selectors | Shared anchored select |
| `InstanceSettingsView.tsx` version, loader, window, runtime, and RAM selectors | In-scope selectors inside existing dialog | Shared anchored select; preserve dialog and state updates |
| `Settings.tsx` Minecraft, download, density, card-size, and animation selectors | In-scope selectors inside existing dialog | Shared anchored select; preserve dialog and preferences |
| `Skins.tsx` Saved Skin action menu and import-model selector | In-scope context menu and selector | Shared foundation; preserve actions and selection |
| `Dropdown.tsx` standalone unanchored component | In-scope but currently unused | Rebase on shared anchored primitive or remove only if confirmed dead |
| `AccountPopover.tsx` top-right account menu | Explicit exception | Do not modify |
| `NotificationCenter`, dialogs, toasts, tooltips, tabs, toggles, OS pickers | Explicit exclusions | Do not migrate |

## Review Focus

- A trigger opened before its portal is mounted must never flash or remain at `(0, 0)`.
- A tall/narrow popup near any viewport edge flips, shifts, and receives usable max dimensions.
- Scroll, resize, anchor resize, and layout shift keep the popup aligned.
- Dismissal by outside click and Escape preserves focus restoration and nested menu behavior.
- Disabled and temporarily unavailable selector values remain visible and cannot be selected.
- Long values, large option sets, and selectors inside dialogs remain usable without clipping.
- Profile dropdown and dialog shells remain untouched by shared CSS selectors.
- Provider SVGs retain authentic brand colors and their intrinsic aspect ratios.

---

### Task 1: Shared popup positioning and surface

**Files:** `src/components/ui/AnchoredPopover.tsx`, `src/fable-theme.css`, `package.json`, `package-lock.json`, `tests/dropdown-system.test.mjs`.

- [ ] Add failing tests for deferred portal mounting, viewport collision configuration, scroll/resize auto-update, outside click, Escape, and shared token styling.
- [ ] Replace manual coordinate calculations with Floating UI `autoUpdate`, `offset`, `flip`, `shift`, and `size`, retaining a body portal, fixed strategy, presence animation, and close callback.
- [ ] Add a shared dropdown surface class/token layer that does not select or style `.account-popover`.
- [ ] Run focused dropdown tests and type checking.

### Task 2: Accessible anchored selectors

**Files:** `src/components/ui/AnchoredSelect.tsx`, `src/components/ui/AnchoredCombobox.tsx` (only if needed), Browse, Project Details, Settings, Instance Settings, Instance Dialogs, Skins, tests.

- [ ] Test arrow/home/end/enter/escape/typeahead, disabled options, selected value, and focus restoration.
- [ ] Implement the shared selector with `listbox`/`option` semantics and `AnchoredPopover` positioning.
- [ ] Migrate every native selector and the Browse datalist without changing the containing dialog shells or business logic.
- [ ] Replace the provider control with a Modrinth-selectable / CurseForge-disabled popup using official logo assets.
- [ ] Run focused selector, Browse, Settings, and skin tests.

### Task 3: Custom popup migration

**Files:** `src/components/instances/InstanceDialogs.tsx`, `src/pages/Skins.tsx`, `src/components/ui/Dropdown.tsx`, existing AnchoredPopover consumers, tests.

- [ ] Test that the version picker and Saved Skin actions use the shared anchor layer and retain their existing content/actions.
- [ ] Migrate their duplicated portal positioning and dismissal logic to `AnchoredPopover`.
- [ ] Confirm every Library and Instance Details `AnchoredPopover` consumer receives the shared surface and positioning automatically.
- [ ] Rebase or remove the unused standalone `Dropdown` after confirming no callers.
- [ ] Run targeted Library, Instance Details, and Skin tests.

### Task 4: Instance icon aspect ratio

**Files:** `src/fable-theme.css`, `src/App.css`, `tests/dropdown-system.test.mjs`.

- [ ] Add a failing source/style assertion for a square icon frame and centered `object-fit: contain` image.
- [ ] Set the Instance Details icon container and image to a stable square aspect ratio with centered containment, preserving rounded corners and background.
- [ ] Run the focused image assertion.

### Task 5: Final verification

**Files:** All touched files.

- [ ] Run the complete frontend test suite.
- [ ] Run TypeScript and production build.
- [ ] Run `git diff --check` and inspect the final migration inventory against the exclusions.
- [ ] Do not launch Tauri or perform manual screenshot testing.