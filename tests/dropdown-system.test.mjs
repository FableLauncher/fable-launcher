// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const anchoredPopover = readFileSync(new URL("../src/components/ui/AnchoredPopover.tsx", import.meta.url), "utf8");
const modalSource = readFileSync(new URL("../src/components/ui/Modal.tsx", import.meta.url), "utf8");
const cardSource = readFileSync(new URL("../src/components/ui/Card.tsx", import.meta.url), "utf8");
const themeCss = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
const anchoredSelectPath = new URL("../src/components/ui/AnchoredSelect.tsx", import.meta.url);
const anchoredSelect = existsSync(anchoredSelectPath) ? readFileSync(anchoredSelectPath, "utf8") : "";
const accountPopoverSource = readFileSync(new URL("../src/components/layout/AccountPopover.tsx", import.meta.url), "utf8");
const instanceContentView = readFileSync(new URL("../src/components/instances/InstanceContentView.tsx", import.meta.url), "utf8");
const instanceDialogs = readFileSync(new URL("../src/components/instances/InstanceDialogs.tsx", import.meta.url), "utf8");
const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
const projectDetails = readFileSync(new URL("../src/components/content/ProjectDetails.tsx", import.meta.url), "utf8");
const instanceSettings = readFileSync(new URL("../src/components/instances/InstanceSettingsView.tsx", import.meta.url), "utf8");
const globalSettings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
const providerSelectPath = new URL("../src/components/content/ContentProviderSelect.tsx", import.meta.url);
const providerSelect = existsSync(providerSelectPath) ? readFileSync(providerSelectPath, "utf8") : "";
const modrinthLogoPath = new URL("../src/assets/providers/modrinth.svg", import.meta.url);
const curseforgeLogoPath = new URL("../src/assets/providers/curseforge.svg", import.meta.url);
const modrinthLogo = existsSync(modrinthLogoPath) ? readFileSync(modrinthLogoPath, "utf8") : "";
const curseforgeLogo = existsSync(curseforgeLogoPath) ? readFileSync(curseforgeLogoPath, "utf8") : "";
const anchoredComboboxPath = new URL("../src/components/ui/AnchoredCombobox.tsx", import.meta.url);
const anchoredCombobox = existsSync(anchoredComboboxPath) ? readFileSync(anchoredComboboxPath, "utf8") : "";
const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
const dropdownSource = readFileSync(new URL("../src/components/ui/Dropdown.tsx", import.meta.url), "utf8");

test("shared modal owns focus entry, containment, return, and nested-popover Escape", () => {
  assert.match(modalSource, /dialogRef/);
  assert.match(modalSource, /previouslyFocusedRef/);
  assert.match(modalSource, /document\.addEventListener\("keydown"/);
  assert.match(modalSource, /event\.key !== "Tab"/);
  assert.match(modalSource, /event\.key === "Escape"/);
  assert.match(modalSource, /\.anchored-popover/);
  assert.match(modalSource, /focus\(\{ preventScroll: true \}\)/);
});

test("anchored popovers use fixed viewport positioning with automatic collision updates", () => {
  assert.match(anchoredPopover, /autoUpdate/);
  assert.match(anchoredPopover, /offset\(/);
  assert.match(anchoredPopover, /flip\(/);
  assert.match(anchoredPopover, /shift\(/);
  assert.match(anchoredPopover, /size\(/);
  assert.match(anchoredPopover, /strategy:\s*"fixed"/);
  assert.match(anchoredPopover, /autoUpdate\(anchor,\s*popover,\s*updatePosition\)/);
  assert.match(anchoredPopover, /presence\.isPresent/);
  assert.match(anchoredPopover, /visibility:\s*positioned\s*\?\s*undefined\s*:\s*"hidden"/);
});

test("anchored popovers keep body portal and outside-click and Escape dismissal", () => {
  assert.match(anchoredPopover, /createPortal\(/);
  assert.match(anchoredPopover, /document\.body/);
  assert.match(anchoredPopover, /document\.addEventListener\("pointerdown"/);
  assert.match(anchoredPopover, /event\.key !== "Escape"/);
  assert.match(anchoredPopover, /claimEscapeKeydown\(event\)/);
  assert.match(anchoredPopover, /onCloseRef\.current\(\)/);
});

test("anchored popovers restore focus to the trigger when Escape has no custom handler", () => {
  assert.match(anchoredPopover, /if \(onEscapeRef\.current\) onEscapeRef\.current\(\);\s*else \{\s*onCloseRef\.current\(\);\s*restoreFocus\(anchorRef\.current\);\s*\}/);
});

test("dialog and account Escape handlers share repeat-safe ownership", () => {
  const instanceImport = readFileSync(new URL("../src/components/instances/InstanceImportDialog.tsx", import.meta.url), "utf8");
  const offlineProfile = readFileSync(new URL("../src/components/layout/OfflineProfileDialog.tsx", import.meta.url), "utf8");
  const addAccount = readFileSync(new URL("../src/components/layout/AddAccountView.tsx", import.meta.url), "utf8");

  for (const source of [instanceSettings, accountPopoverSource, instanceDialogs, instanceImport, offlineProfile, addAccount]) {
    assert.match(source, /claimEscapeKeydown\(event\)/);
  }
});

test("keyboard focus in body-portaled menus has a visible outline", () => {
  const focusRule = themeCss.match(/:root \.anchored-popover\.fable-dropdown-surface :is\([^)]*\):focus-visible\s*\{([^}]*)\}/s);
  assert.ok(focusRule, "portaled menu items need a dedicated focus-visible rule");
  assert.match(focusRule[1], /outline:\s*2px solid color-mix\(in srgb, var\(--accent\) 50%, white\)/);
});

test("launcher and modal focus indicators stay visible with a dark custom accent", () => {
  const appFocusRule = themeCss.match(/\.app-shell :is\(button, a, \[role="button"\], \[role="menuitem"\]\):focus-visible\s*\{([^}]*)\}/);
  const modalFocusRule = themeCss.match(/:root :is\(\.global-settings-dialog, \.modal-backdrop, \.account-popover\) :is\(button, a, \[role="button"\]\):focus-visible\s*\{([^}]*)\}/);

  assert.ok(appFocusRule, "application controls need a shared focus-visible rule");
  assert.ok(modalFocusRule, "modal controls need a shared focus-visible rule");
  assert.match(appFocusRule[1], /outline:\s*2px solid color-mix\(in srgb, var\(--accent\) 50%, white\)/);
  assert.match(modalFocusRule[1], /outline:\s*2px solid color-mix\(in srgb, var\(--accent\) 50%, white\)/);
});

test("Browse project-card details and actions are separate keyboard targets", () => {
  assert.doesNotMatch(cardSource, /role=\{onClick \? "button" : undefined\}/);
  assert.match(browseSource, /className="browse-project-open"/);
  assert.match(browseSource, /stopPropagation\(\);\s*openProject\(project\)/);
  assert.match(themeCss, /\.app-shell \.browse-card:focus-within\s*\{[^}]*outline:/);
});

test("Browse category tabs support roving keyboard focus and a labelled results panel", () => {
  assert.match(browseSource, /handleCategoryTabKeyDown/);
  assert.match(browseSource, /tabIndex=\{category === tab \? 0 : -1\}/);
  assert.match(browseSource, /aria-controls="browse-category-results"/);
  assert.match(browseSource, /role="tabpanel"[\s\S]*aria-labelledby=\{`browse-category-tab-/);
});

test("instance-context Browse starts on a visible category tab", () => {
  assert.match(browseSource, /const startingCategory = initialSessionState\?\.category \?\? initialCategory/);
  assert.match(browseSource, /instanceContext && startingCategory === "Modpacks" \? "Mods" : startingCategory/);
});

test("anchored popovers and the profile menu share the Void Black surface and item states", () => {
  assert.match(anchoredPopover, /fable-dropdown-surface/);
  assert.match(themeCss, /:root :is\(\.anchored-popover\.fable-dropdown-surface, \.account-popover\)\s*\{[^}]*background:\s*var\(--surface-void\)/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-dropdown-surface :where\(/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-dropdown-surface :where\(button\.danger\)/);
  assert.match(themeCss, /\.anchored-popover\.fable-dropdown-surface[^{}]*\.account-popover/);
});

test("body-portaled selector and installed-content styles do not depend on app-shell ancestry", () => {
  assert.match(themeCss, /:root \.fable-select-trigger\s*\{/);
  assert.match(themeCss, /:root \.fable-combobox-input\s*\{/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-select-popover \.fable-select-options\s*\{/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-select-popover \.fable-select-option\s*\{/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-combobox-popover \.fable-combobox-options\s*\{/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-combobox-popover \.fable-combobox-option\s*\{/);
  assert.match(themeCss, /:root \.anchored-popover\.instance-content-context-popover \.instance-content-row-menu\s*\{/);
  assert.doesNotMatch(themeCss, /\.app-shell \.fable-select-trigger|\.app-shell \.fable-combobox-input|\.app-shell \.fable-select-options|\.app-shell \.fable-combobox-options|\.app-shell \.instance-content-row-menu/);
  assert.match(instanceContentView, /className="instance-content-context-popover"/);
});

test("profile portal shares dropdown surface tokens without changing account actions", () => {
  assert.match(themeCss, /:root :is\(\.anchored-popover\.fable-dropdown-surface,\s*\.account-popover\)\s*\{[^}]*border-radius:\s*var\(--radius-card\)/s);
  assert.match(themeCss, /:root :is\(\.anchored-popover\.fable-dropdown-surface,\s*\.account-popover\)\s*\{[^}]*z-index:\s*1300/s);
  assert.match(accountPopoverSource, /onSelectAccount/);
  assert.match(accountPopoverSource, /onRemoveAccount/);
  assert.match(accountPopoverSource, /onAddAccount/);
  assert.match(accountPopoverSource, /handleKeyDown/);
  assert.match(accountPopoverSource, /handlePointerDown/);
  assert.match(accountPopoverSource, /triggerRef\.current\?\.focus\(\)/);
});

test("dropdown keyboard navigation wraps and skips disabled options", async () => {
  const navigation = await import("../src/components/ui/optionNavigation.ts").catch(() => ({}));
  assert.equal(typeof navigation.getNextEnabledOptionIndex, "function");
  const options = [
    { disabled: false },
    { disabled: true },
    { disabled: false },
  ];
  assert.equal(navigation.getNextEnabledOptionIndex(options, 0, 1), 2);
  assert.equal(navigation.getNextEnabledOptionIndex(options, 2, 1), 0);
  assert.equal(navigation.getNextEnabledOptionIndex(options, 0, -1), 2);
  assert.equal(navigation.getNextEnabledOptionIndex([{ disabled: true }], -1, 1), -1);
});

test("shared single-select preserves listbox semantics, keyboard access, and disabled options", () => {
  assert.notEqual(anchoredSelect, "");
  assert.match(anchoredSelect, /<AnchoredPopover/);
  assert.match(anchoredSelect, /role="listbox"/);
  assert.match(anchoredSelect, /role="option"/);
  assert.match(anchoredSelect, /aria-selected=/);
  assert.match(anchoredSelect, /matchAnchorWidth = true/);
  assert.match(anchoredSelect, /disabled=\{option\.disabled\}/);
  assert.match(anchoredSelect, /getNextEnabledOptionIndex/);
  assert.match(anchoredSelect, /event\.key === "Escape"/);
  assert.match(anchoredSelect, /event\.key === "Home"/);
  assert.match(anchoredSelect, /event\.key === "End"/);
  assert.match(themeCss, /:root \.fable-select-trigger\s*\{[^}]*background:\s*var\(--surface-void\)/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-select-popover \.fable-select-options\s*\{[^}]*overflow-y:\s*auto/);
});

test("Create Instance version menu uses the shared anchored positioning", () => {
  assert.match(instanceDialogs, /<AnchoredPopover[\s\S]*className="create-version-popover"/);
  assert.doesNotMatch(instanceDialogs, /gameVersionPosition|setGameVersionPosition/);
  assert.match(instanceDialogs, /role="combobox"/);
  assert.match(instanceDialogs, /aria-autocomplete="list"/);
  assert.match(instanceDialogs, /getNextEnabledOptionIndex/);
  assert.match(instanceDialogs, /event\.key === "ArrowDown"/);
  assert.match(instanceDialogs, /event\.key === "Enter"/);
});

test("Saved Skin context menu uses the shared anchored positioning", () => {
  assert.match(skinsPage, /<AnchoredPopover[\s\S]*className="[^"]*skin-card-menu-portal"/);
  assert.doesNotMatch(skinsPage, /menuPosition|setMenuPosition/);
  assert.doesNotMatch(skinsPage, /closeMenuOutside|closeMenuOnResize/);
});

test("Project Details version filters use the shared selector without native select popups", () => {
  assert.equal((projectDetails.match(/<select\b/g) ?? []).length, 0);
  assert.ok((projectDetails.match(/<AnchoredSelect\b/g) ?? []).length >= 3);
  assert.match(projectDetails, /versionLoaderFilter/);
  assert.match(projectDetails, /versionGameFilter/);
  assert.match(projectDetails, /versionChannelFilter/);
});

test("Instance and global Settings selectors use the shared anchored selector", () => {
  assert.equal((instanceSettings.match(/<select\b/g) ?? []).length, 0);
  assert.ok((instanceSettings.match(/<AnchoredSelect\b/g) ?? []).length >= 7);
  assert.equal((globalSettings.match(/<select\b/g) ?? []).length, 0);
  assert.ok((globalSettings.match(/<AnchoredSelect\b/g) ?? []).length >= 5);
});

test("global Settings search suggestions use the shared anchored popup", () => {
  assert.match(globalSettings, /import \{ AnchoredPopover \} from "\.\.\/components\/ui\/AnchoredPopover"/);
  assert.match(globalSettings, /import \{ claimEscapeKeydown \} from "\.\.\/components\/ui\/escape"/);
  assert.match(globalSettings, /<AnchoredPopover[\s\S]*anchorRef=\{searchAnchorRef\}[\s\S]*open=\{isOpen && searchResultsOpen/);
  assert.match(globalSettings, /role="listbox" aria-label=\{t\("ui\.matchingSettingsLabel"\)\}/);
  assert.match(globalSettings, /setSearchResultsOpen\(false\)/);
  assert.match(globalSettings, /aria-activedescendant=\{activeSearchResult/);
  assert.match(globalSettings, /activeSearchResult/);
  assert.match(globalSettings, /if \(event\.key === "Escape"\) \{\s*if \(nestedDialogs\.length > 0 && nestedDialogs\.item\(nestedDialogs\.length - 1\) !== dialogRef\.current\) return;\s*if \(!claimEscapeKeydown\(event\) \|\| closing\) return;\s*if \(searchResultsOpen\) \{\s*setSearchResultsOpen\(false\)/);
});

test("instance dialog form selectors use AnchoredSelect while native dialogs remain", () => {
  assert.equal((instanceDialogs.match(/<select\b/g) ?? []).length, 0);
  assert.ok((instanceDialogs.match(/<AnchoredSelect\b/g) ?? []).length >= 2);
  assert.match(instanceDialogs, /\bopen\(/);
  assert.match(instanceDialogs, /createDialog\.loadingCompatibleVersions/);
  assert.match(instanceDialogs, /actionsDialog\.javaRuntime\.automatic/);
});

test("skin import model selector uses the shared anchored selector", () => {
  assert.equal((skinsPage.match(/<select\b/g) ?? []).length, 0);
  assert.match(skinsPage, /<AnchoredSelect/);
  assert.match(skinsPage, /auto-detect/);
});

test("standalone Dropdown delegates positioning and presentation to AnchoredPopover", () => {
  assert.match(dropdownSource, /<AnchoredPopover/);
  assert.match(dropdownSource, /anchorRef/);
  assert.match(dropdownSource, /role="menu"/);
  assert.doesNotMatch(dropdownSource, /className="dropdown-menu/);
  assert.doesNotMatch(dropdownSource, /useMotionPresence/);
});

test("specialized popovers leave positioning to the shared foundation", () => {
  assert.doesNotMatch(appCss, /\.create-version-popover\s*\{[^}]*position:\s*fixed/s);
  assert.doesNotMatch(themeCss, /\.skin-model-edit-popover\s*\{[^}]*position:\s*fixed/s);
  assert.doesNotMatch(themeCss, /\.skin-card-menu-portal\s*\{[^}]*position:\s*fixed/s);
  assert.match(themeCss, /\.skin-model-edit-popover\s*\{[^}]*background:\s*var\(--surface-void\)/s);
  assert.match(themeCss, /\.skin-card-menu-portal\s*\{[^}]*background:\s*var\(--surface-void\)/s);
});

test("provider selector preserves Modrinth functionality and marks CurseForge unavailable", () => {
  assert.notEqual(providerSelect, "");
  assert.match(providerSelect, /AnchoredPopover/);
  assert.match(providerSelect, /aria-disabled/);
  assert.match(providerSelect, /providerSelect\.badges\.\$\{provider\.badgeKey\}/);
  assert.match(providerSelect, /onValueChange\(provider\.id\)/);
  assert.match(providerSelect, /role="listbox"/);
  assert.match(providerSelect, /role="option"/);
  assert.match(providerSelect, /modrinthLogo/);
  assert.match(providerSelect, /curseforgeLogo/);
  assert.match(providerSelect, /<img[^>]*src=\{provider\.logo\}/);
  assert.match(providerSelect, /getNextEnabledOptionIndex/);
  assert.match(providerSelect, /event\.key === "ArrowDown"/);
  assert.match(providerSelect, /event\.key === "Home"/);
  assert.match(providerSelect, /event\.key === "End"/);
});

test("provider logos use authentic local SVGs with intrinsic aspect ratios and brand colors", () => {
  assert.match(modrinthLogo, /viewBox=/);
  assert.match(curseforgeLogo, /viewBox=/);
  assert.match(modrinthLogo, /#1bd96a/i);
  assert.match(curseforgeLogo, /#f16436/i);
  assert.match(providerSelect, /browse-provider-logo/);
  assert.match(themeCss, /\.browse-provider-logo\s*\{[^}]*object-fit:\s*contain/s);
  assert.match(themeCss, /\.browse-provider-logo\s*\{[^}]*width:/s);
  assert.match(themeCss, /\.browse-provider-logo\s*\{[^}]*height:/s);
});

test("provider status badges distinguish available and coming-soon sources", () => {
  assert.match(themeCss, /\.browse-provider-badge\.available/);
  assert.match(themeCss, /\.browse-provider-badge\.coming-soon/);
});

test("Browse portal dropdowns use compact Discovery-scoped layouts", () => {
  assert.match(anchoredCombobox, /popoverClassName/);
  assert.match(anchoredCombobox, /matchAnchorWidth/);
  assert.match(browseSource, /popoverClassName="browse-version-popover"/);
  assert.match(browseSource, /<AnchoredSelect[^>]*matchAnchorWidth/);
  assert.match(themeCss, /:root \.anchored-popover\.fable-dropdown-surface\.browse-provider-popover\s*\{[^}]*width:\s*248px/s);
  assert.match(themeCss, /:root \.anchored-popover\.fable-dropdown-surface\.browse-provider-popover \.browse-provider-logo\s*\{[^}]*width:\s*32px[^}]*height:\s*26px[^}]*object-fit:\s*contain/s);
  assert.match(themeCss, /:root \.anchored-popover\.fable-dropdown-surface\.browse-provider-popover \.browse-provider-option:disabled\s*\{[^}]*opacity:\s*1/s);
  assert.match(themeCss, /:root \.anchored-popover\.fable-dropdown-surface\.browse-version-popover \.fable-combobox-options\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*max-height:\s*240px/s);
  assert.match(themeCss, /:root \.anchored-popover\.fable-select-popover \.fable-select-options\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s);
});

test("editable version combobox preserves free text and uses anchored listbox suggestions", () => {
  assert.notEqual(anchoredCombobox, "");
  assert.match(anchoredCombobox, /role="combobox"/);
  assert.match(anchoredCombobox, /aria-autocomplete="list"/);
  assert.match(anchoredCombobox, /<AnchoredPopover/);
  assert.match(anchoredCombobox, /role="listbox"/);
  assert.match(anchoredCombobox, /onValueChange\(event\.currentTarget\.value\)/);
  assert.match(themeCss, /:root \.fable-combobox-input\s*\{[^}]*background:\s*var\(--surface-void\)/);
});

test("Browse filters and provider use shared dropdown controls instead of native popups", () => {
  assert.equal((browseSource.match(/<select\b/g) ?? []).length, 0);
  assert.equal((browseSource.match(/<datalist\b/g) ?? []).length, 0);
  assert.match(browseSource, /<ContentProviderSelect/);
  assert.match(browseSource, /<AnchoredCombobox/);
  assert.ok((browseSource.match(/<AnchoredSelect\b/g) ?? []).length >= 5);
});

test("instance icon normalization preserves source aspect ratio", async () => {
  const iconGeometry = await import("../src/features/iconGeometry.ts").catch(() => ({}));
  assert.equal(typeof iconGeometry.getContainedIconRect, "function");
  assert.deepEqual(iconGeometry.getContainedIconRect(400, 800, 128), { x: 32, y: 0, width: 64, height: 128 });
  assert.deepEqual(iconGeometry.getContainedIconRect(800, 400, 128), { x: 0, y: 32, width: 128, height: 64 });
  assert.deepEqual(iconGeometry.getContainedIconRect(256, 256, 128), { x: 0, y: 0, width: 128, height: 128 });
  assert.equal(iconGeometry.getContainedIconRect(0, 400, 128), null);
  assert.match(instanceDialogs, /getContainedIconRect\(image\.naturalWidth, image\.naturalHeight, size\)/);
  assert.doesNotMatch(instanceDialogs, /drawImage\(image, 0, 0, size, size\)/);
});

test("Instance Details icon frame is square and contains the source image", () => {
  assert.match(themeCss, /\.app-shell \.instance-detail-page \.instance-detail-icon\s*\{[^}]*aspect-ratio:\s*1\s*\/\s*1/s);
  assert.match(themeCss, /\.app-shell \.instance-detail-page \.instance-detail-icon img\s*\{[^}]*object-fit:\s*contain/s);
  assert.match(themeCss, /\.app-shell \.instance-detail-page \.instance-detail-icon img\s*\{[^}]*object-position:\s*center/s);
});