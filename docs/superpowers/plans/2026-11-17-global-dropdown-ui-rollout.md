# Global Dropdown UI Rollout Plan

> **For agentic workers:** Implement the inventory below against the approved Discovery treatment; preserve all behavior and test each step.

**Goal:** Apply the approved Discovery dropdown visual standard to every active application-owned dropdown while preserving existing dimensions where content requires them and preserving all interactions.

**Architecture:** Keep `AnchoredPopover`/Floating UI as the positioning and dismissal foundation. Move shared option-list layout rules to selectors rooted at the body-portaled `.anchored-popover`; retain owner-specific width/height modifiers. Bring the profile popover surface and focus/disabled treatment onto shared tokens without changing its positioning, actions, or selection behavior.

**Tech Stack:** React, TypeScript, Floating UI, CSS custom properties, Node test runner, Tauri 2.

**Spec:** User request in the 2026-11-17 session, “Global Dropdown UI Rollout.”

## Global Constraints

- Preserve all selection, filtering, sorting, persistence, keyboard, Escape, outside-click, loading, empty, disabled, and error behavior.
- Keep Discovery as the visual source of truth; do not redesign page layouts or the theme.
- Portal content is attached to `document.body`, so its rules must not depend on `.app-shell` ancestry.
- Do not change profile dropdown behavior or available actions; only unify its appearance.
- Preserve modal shells, NotificationCenter dialog, native OS dialogs, tabs/segmented controls, toggles, and inline Java runtime choice cards.
- Reuse existing CSS tokens and Floating UI; add no dependencies.
- Reuse the already-running Tauri instance and do not terminate or duplicate it.

## Audited Inventory

| Owner / page | Dropdown instances | Current implementation | Action |
|---|---:|---|---|
| Browse / Discovery | 7 | Provider popover, version combobox, loader/category/environment/sort selects, datapack world select | Keep dimensions and behavior; use shared portal option layout, provider panel modifier |
| TopBar profile | 1 | Custom body portal, own positioning/focus loop | Shared surface and state tokens only; preserve actions, geometry logic, and interaction behavior |
| Instances / Library toolbar | 3 | Anchored sort, group, and filter menus | Shared surface/items; retain content-specific widths |
| InstanceActionMenu | 2 variants | Anchored action menu and Library menu/submenu | Shared surface/items; preserve actions and submenu behavior |
| LibraryGroupSection | 1 | Anchored membership menu | Shared surface/items; preserve multi-select behavior |
| InstanceContentView | 3 | Anchored sort, checkbox filter, and row-action menus | Move portal styles out of `.app-shell`; preserve dialog semantics and actions |
| Create Instance | 3 | Searchable version popup plus loader-version and Java selects | Shared portal option layout; preserve searchable picker and dialog shell |
| Instance Settings | 8 | Anchored version, tracking, loader, resolution, runtime, and RAM selects | Shared selector layout; retain trigger widths and settings callbacks |
| Project Details | 3 | Anchored loader/version/channel filters | Shared selector layout |
| Global Settings | 6 | Five anchored selects and anchored search suggestions | Shared selector layout; preserve Settings dialog and suggestion behavior |
| Skins | 2 | Saved-skin menu and import-model select | Shared surface/items |
| SkinPreview | 1 | Anchored model editor | Shared surface/items; preserve group-style content |
| Generic `Dropdown` wrapper | 0 callers | Wraps `AnchoredPopover` | Keep as a compatible shared API; no caller migration needed |
| NotificationCenter | 0 dropdowns | Inline dialog panel, `role="dialog"` | Exclude as dialog-style overlay |
| JavaManager inline choices | 0 dropdowns | Visible runtime rows and segmented source buttons | Exclude; not popup selectors |
| Modal/native picker surfaces | 0 dropdowns | Modal dialogs and OS-owned file/folder pickers | Preserve unchanged |
| Other pages (Home, Downloads, Servers, Accounts, Instance Details outside content view) | 0 discovered | No application-owned anchored selector/menu found | No change |

**Total:** 40 active dropdown/select instances audited; 40 in-scope instances receive or retain the approved visual foundation. The generic wrapper is an unused implementation, not an active instance.

## Review Focus

- Body portals must receive styles with no `.app-shell` ancestor; verify single-select, combobox, row actions, and profile surface rules.
- Long option lists retain scrolling and existing max-height/width modifiers.
- Profile menu actions, focus loop, dismissal, and custom position remain unchanged.
- Dialog, notification, tooltip, segmented-control, and native OS surfaces must remain outside the dropdown CSS selectors.
- Hover, selected, focused, disabled, and unavailable states must retain readable contrast.

---

### Task 1: Shared portal styling

**Files:** `src/fable-theme.css`, `tests/dropdown-system.test.mjs`.

- [ ] Add failing assertions that shared list styles are rooted at `.anchored-popover` and do not depend on `.app-shell`.
- [ ] Generalize the existing Discovery list layout to all shared selects/comboboxes; retain the Discovery 240px version cap, 248px provider panel, and trigger-width modifiers.
- [ ] Re-scope installed-content row menu overrides to its anchored portal; keep existing menu geometry.
- [ ] Run focused dropdown tests and inspect computed selectors in the running app.

### Task 2: Profile surface consistency

**Files:** `src/fable-theme.css`, `tests/dropdown-system.test.mjs`.

- [ ] Add an assertion for shared surface tokens and preserved profile behavior markers.
- [ ] Apply surface border/background/radius/shadow and consistent interactive states to the profile portal with a root-scoped selector.
- [ ] Preserve AccountPopover positioning, dimensions logic, action callbacks, ordering, focus trap, and close behavior.
- [ ] Run focused tests and visually inspect the profile menu.

### Task 3: Inventory and final verification

**Files:** `docs/superpowers/plans/2026-11-17-global-dropdown-ui-rollout.md` and test/build outputs.

- [ ] Reconcile the full source inventory against all call sites and exclusions.
- [ ] Visually inspect major page dropdowns at 1536×864 in the already-running Tauri app.
- [ ] Run relevant tests, full `npm test`, `npm run build`, TypeScript, and `git diff --check`.
- [ ] Report any live-view states not safely or reliably inspected; do not claim unobserved menus were visually verified.
