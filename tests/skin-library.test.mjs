// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  filterDefaultSkins,
  filterSkinEntries,
  getSkinNameFromPath,
  getSkinModelLabel,
  getSelectedSkinThumbnail,
  DEFAULT_CAPE_PREVIEW_SETTINGS,
  NO_CAPE_ID,
  SKIN_TABS,
  validateMinecraftUsername,
} from "../src/features/skins/model.ts";
import {
  buildMosaicarySkinsUrl,
  filterMosaicaryByPublishedDate,
  parseMosaicarySkinPage,
  parseMosaicarySkinTags,
} from "../src/features/skins/mosaicary.ts";
import {
  getSkinApplicationMode,
  initialSkinApplicationState,
  isOfflineSkinConfirmed,
  reduceSkinApplicationState,
} from "../src/features/skins/application-state.ts";
import {
  MicrosoftApplicationCooldownManager,
  parseMinecraftRateLimitError,
} from "../src/features/skins/application-cooldown.ts";
import {
  DEFAULT_SKINS_EXPANDED_KEY,
  parseExpandedPreference,
  readExpandedPreference,
  SAVED_SKINS_EXPANDED_KEY,
  writeExpandedPreference,
} from "../src/features/skins/section-preferences.ts";

let skinsSessionStateModule = null;
try {
  skinsSessionStateModule = await import("../src/features/skins/session-state.ts");
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
}

const skins = [
  { id: "one", name: "Midnight", model: "classic", importedAt: 1, thumbnailDataUrl: "" },
  { id: "two", name: "Sky Blue", model: "slim", importedAt: 2, thumbnailDataUrl: "" },
];

test("skins section exposes only My Skins, Capes, and Browse in order", () => {
  assert.deepEqual(SKIN_TABS.map(({ id }) => id), ["my-skins", "capes", "browse"]);
  assert.equal(SKIN_TABS.some(({ label }) => label === "History"), false);
});

test("Spanish skin guidance includes the signed-in Microsoft cape requirement", () => {
  const spanish = JSON.parse(readFileSync(new URL("../src/i18n/locales/es/accounts.json", import.meta.url), "utf8"));
  assert.match(spanish.skins.runtimeNote, /capas/i);
  assert.match(spanish.skins.runtimeNote, /Microsoft/i);
  assert.match(spanish.skins.runtimeNote, /perfiles? de Minecraft/i);
  assert.match(spanish.skins.runtimeNote, /sesión iniciada/i);
});

test("skin tabs expose a keyboard-operable tablist and an associated tabpanel", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  assert.match(skinsPage, /id=\{`skins-tab-\$\{id\}`\}/);
  assert.match(skinsPage, /aria-controls=\{`skins-tabpanel-\$\{id\}`\}/);
  assert.match(skinsPage, /aria-selected=\{tab === id\}/);
  assert.match(skinsPage, /tabIndex=\{tab === id \? 0 : -1\}/);
  assert.doesNotMatch(skinsPage, /aria-current=\{tab === id/);
  assert.match(skinsPage, /id=\{`skins-tabpanel-\$\{tab\}`\}[\s\S]*?role="tabpanel"/);
  assert.match(skinsPage, /aria-labelledby=\{`skins-tab-\$\{tab\}`\}/);
  assert.match(skinsPage, /event\.key === "ArrowRight"/);
  assert.match(skinsPage, /event\.key === "Home"/);
  assert.match(skinsPage, /event\.key === "End"/);
});

test("Saved and Default sections expand independently and both start open", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  assert.match(skinsPage, /useState\(initialSessionState\?\.savedExpanded \?\? readExpandedPreference\(SAVED_SKINS_EXPANDED_KEY\)\)/);
  assert.match(skinsPage, /useState\(initialSessionState\?\.defaultsExpanded \?\? readExpandedPreference\(DEFAULT_SKINS_EXPANDED_KEY\)\)/);
  assert.match(skinsPage, /aria-expanded=\{savedExpanded\}/);
  assert.match(skinsPage, /aria-expanded=\{defaultsExpanded\}/);
  assert.match(skinsPage, /setSavedExpanded\(next\).*writeExpandedPreference\(SAVED_SKINS_EXPANDED_KEY, next\)/);
  assert.match(skinsPage, /setDefaultsExpanded\(next\).*writeExpandedPreference\(DEFAULT_SKINS_EXPANDED_KEY, next\)/);
  assert.doesNotMatch(skinsPage, /skin-collection-tabs|SKIN_COLLECTIONS/);
});

test("Saved Skin context menu uses the shared anchored presence and remains inert while closing", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const anchoredPopover = readFileSync(new URL("../src/components/ui/AnchoredPopover.tsx", import.meta.url), "utf8");
  assert.match(skinsPage, /<AnchoredPopover[\s\S]*className="[^\"]*skin-card-menu-portal"/);
  assert.match(skinsPage, /onEscape=\{\(\) => \{ setMenuSkinId\(null\); skinMenuAnchorRef\.current\?\.focus\(\); \}\}/);
  assert.match(anchoredPopover, /fable-motion-presence fable-motion-menu/);
  assert.match(anchoredPopover, /inert=\{presence\.isInert \|\| !positioned\}/);
  assert.doesNotMatch(skinsPage, /if \(menuSkinId\) previousMenuSkinIdRef\.current/);
  assert.match(skinsPage, /previousMenuSkinIdRef\.current = skinId/);
  assert.match(skinsPage, /Rename/);
  assert.match(skinsPage, /Remove/);
});

test("skin categories share one scroll region without resizing the preview", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const pageLayout = theme.match(/\.app-shell \.main-content > \.skins-page\s*\{([^}]+)\}/s)?.[1] ?? "";
  const workspace = theme.match(/\.app-shell \.skins-workspace\s*\{([^}]+)\}/s)?.[1] ?? "";
  const previewPanel = theme.match(/\.app-shell \.skin-preview-panel\s*\{([^}]+)\}/s)?.[1] ?? "";
  const previewCanvas = theme.match(/\.app-shell \.skin-preview-canvas\s*\{([^}]+)\}/s)?.[1] ?? "";
  const libraryPanel = theme.match(/\.app-shell \.skin-library-panel\s*\{([^}]+)\}/s)?.[1] ?? "";
  const collectionScroller = theme.match(/\.app-shell \.skin-collections-scroll\s*\{([^}]+)\}/s)?.[1] ?? "";
  const cardGrid = theme.match(/\.app-shell \.skin-card-grid\s*\{([^}]+)\}/s)?.[1] ?? "";
  const collectionScrollerStart = skinsPage.indexOf('<div className="skin-collections-scroll"');
  const collectionContent = collectionScrollerStart >= 0
    ? skinsPage.slice(collectionScrollerStart, skinsPage.indexOf('className="skin-runtime-note"', collectionScrollerStart))
    : "";

  assert.match(pageLayout, /height:\s*100%/);
  assert.match(pageLayout, /grid-template-rows:\s*auto auto minmax\(0,\s*1fr\)/);
  assert.match(pageLayout, /overflow:\s*hidden/);
  assert.match(workspace, /grid-template-columns:\s*minmax\(280px,\s*29%\)\s*minmax\(0,\s*1fr\)/);
  assert.match(previewPanel, /min-height:\s*0/);
  assert.match(previewPanel, /overflow:\s*hidden/);
  assert.match(previewCanvas, /width:\s*100%/);
  assert.match(previewCanvas, /height:\s*100%/);
  assert.match(libraryPanel, /overflow:\s*hidden/);
  assert.ok(collectionScrollerStart >= 0);
  assert.match(collectionScroller, /min-height:\s*0/);
  assert.match(collectionScroller, /overflow-y:\s*auto/);
  assert.match(collectionContent, /id="saved-skins-content"/);
  assert.match(collectionContent, /id="default-skins-content"/);
  assert.match(collectionContent, /onScroll=\{\(\) => setMenuSkinId\(null\)\}/);
  assert.doesNotMatch(cardGrid, /max-height:|overflow:\s*auto|overflow-y:\s*(?:auto|scroll)/);
});

test("skin accordion preferences default open, persist independently, and fail safely", () => {
  assert.equal(SAVED_SKINS_EXPANDED_KEY, "fable-saved-skins-expanded");
  assert.equal(DEFAULT_SKINS_EXPANDED_KEY, "fable-default-skins-expanded");
  assert.equal(parseExpandedPreference(null), true);
  assert.equal(parseExpandedPreference("invalid"), true);
  assert.equal(parseExpandedPreference("false"), false);

  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  writeExpandedPreference(SAVED_SKINS_EXPANDED_KEY, false, storage);
  assert.equal(readExpandedPreference(SAVED_SKINS_EXPANDED_KEY, storage), false);
  assert.equal(readExpandedPreference(DEFAULT_SKINS_EXPANDED_KEY, storage), true);
  assert.equal(readExpandedPreference(SAVED_SKINS_EXPANDED_KEY, { getItem: () => { throw new Error("blocked"); } }), true);
  assert.doesNotThrow(() => writeExpandedPreference(DEFAULT_SKINS_EXPANDED_KEY, false, { setItem: () => { throw new Error("blocked"); } }));
});

test("Add Skin stays first in Saved Skins and uses the validated native drop staging", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const savedSection = skinsPage.slice(skinsPage.indexOf('id="saved-skins-content"'), skinsPage.indexOf('id="default-skins-toggle"'));
  assert.match(savedSection, /className="skin-import-tile"/);
  assert.match(savedSection, /className="skin-import-title"\>\{t\("skins\.addSkin"\)\}/);
  assert.doesNotMatch(savedSection, /skin-import-hint|Drag and drop a skin file/);
  assert.ok(savedSection.indexOf('className="skin-import-tile"') < savedSection.indexOf("filteredSkins.map"));
  assert.match(theme, /\.app-shell \.skin-import-tile\s*\{[^}]*height:\s*234px/s);
  assert.match(theme, /\.app-shell \.skin-import-tile\s*\{[^}]*justify-content:\s*center/s);
  assert.match(theme, /\.app-shell \.skin-import-tile \.skin-import-copy\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(theme, /\.app-shell \.skin-import-tile \.skin-import-icon\s*\{[^}]*border-radius:\s*50%/s);
  assert.match(skinsPage, /prepare_skin_import_path/);
  assert.match(skinsPage, /onDragDropEvent/);
  assert.doesNotMatch(skinsPage, /SKIN_COLLECTIONS/);
});

test("shared player preview uses bounded orbit controls and renderer-owned auto-rotation", () => {
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  assert.match(preview, /viewer\.controls\.enableRotate = true/);
  assert.match(preview, /viewer\.controls\.enableZoom = true/);
  assert.match(preview, /viewer\.controls\.enablePan = false/);
  assert.match(preview, /viewer\.controls\.minDistance =/);
  assert.match(preview, /viewer\.controls\.maxDistance =/);
  assert.match(preview, /viewer\.controls\.minPolarAngle = 0\.01/);
  assert.match(preview, /viewer\.controls\.maxPolarAngle = Math\.PI - 0\.01/);
  assert.match(preview, /viewer\.autoRotate = !reducedMotion && !motionPreference\.matches && !interactionPaused/);
  assert.match(preview, /viewer\.autoRotateSpeed = 0\.5/);
  assert.match(preview, /interactionSurface\.addEventListener\("pointerdown"/);
  assert.match(preview, /interactionSurface\.addEventListener\("pointerup"/);
  assert.match(preview, /interactionSurface\.addEventListener\("pointercancel"/);
  assert.match(preview, /interactionSurface\.addEventListener\("wheel"/);
  assert.match(preview, /motionPreference\.addEventListener\("change"/);
  assert.match(preview, /interactionSurface\.removeEventListener\("pointerdown"/);
  assert.equal((preview.match(/new SkinViewer\(/g) ?? []).length, 1);
  assert.doesNotMatch(preview, /requestAnimationFrame/);
  assert.match(theme, /\.app-shell \.skin-preview-panel-browse \.skin-preview-canvas\s*\{[^}]*pointer-events:\s*auto/s);
  assert.doesNotMatch(theme, /\.app-shell \.skin-preview-panel-browse \.skin-preview-canvas\s*\{[^}]*pointer-events:\s*none/s);
});

test("Capes preview controls remain available without a preview footer", () => {
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");

  assert.doesNotMatch(preview, /skin-preview-controls|skin-preview-state-caption/);
  const stateButtonIndex = preview.indexOf('className="skin-preview-state-toggle"');
  const editButtonIndex = preview.indexOf('className="skin-preview-model-edit-trigger"');
  assert.ok(stateButtonIndex >= 0 && stateButtonIndex < editButtonIndex);
  assert.match(preview, /className="skin-preview-state-toggle"[\s\S]*?cycleCapePreviewState/);
  assert.match(preview, /aria-label=\{t\("skins\.preview\.previewStateAria"/);
  assert.doesNotMatch(preview, /skin-preview-footer|skin-preview-help-icon|skins\.preview\.help/);
  assert.doesNotMatch(theme, /\.skin-preview-footer|\.skin-preview-help-icon|\.skin-preview-label/);

  assert.match(preview, /const previewZoom = getSkinPreviewZoom\(/);
  assert.match(preview, /zoom:\s*previewZoom/);
  assert.match(preview, /fov:\s*PREVIEW_FIELD_OF_VIEW/);
  assert.match(preview, /Math\.max\(1,\s*panel\.clientHeight\)/);
  assert.match(preview, /Math\.max\(1,\s*container\.clientHeight\)/);

  assert.match(theme, /\.app-shell \.skin-preview-state-toggle\s*\{[^}]*position:\s*absolute/s);
  assert.match(theme, /\.app-shell \.skin-preview-state-toggle\s*\{[^}]*top:\s*10px/s);
  assert.match(theme, /\.app-shell \.skin-preview-state-toggle\s*\{[^}]*right:\s*48px/s);
  assert.match(theme, /\.app-shell \.skin-preview-state-toggle\s*\{[^}]*z-index:\s*4/s);
  assert.doesNotMatch(theme, /\.skin-preview-controls|\.skin-preview-state-caption/);
});

test("Skins keeps one shared preview mounted outside the Browse tab branch", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  const contentStart = skinsPage.indexOf('className="skins-tab-content"');
  const browseBranchIndex = skinsPage.indexOf('{tab === "browse" ? (', contentStart);
  const sharedPreviewIndex = skinsPage.indexOf("<SkinPreview", contentStart);

  assert.ok(sharedPreviewIndex >= 0 && sharedPreviewIndex < browseBranchIndex);
  assert.doesNotMatch(browser, /<SkinPreview\b/);
});

test("Browse selection is page-scoped and persisted render data excludes import tokens", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");

  assert.match(browser, /export interface BrowsePreviewSelectionState/);
  assert.match(browser, /selectedPreview:\s*Omit<SkinFilePreview,\s*"importToken">/);
  assert.match(browser, /playerLookup:\s*Omit<MinecraftSkinLookup,\s*"importToken">/);
  assert.match(browser, /browsePreviewSelection:\s*BrowsePreviewSelectionState/);
  assert.match(skinsPage, /useState<BrowsePreviewSelectionState>\(\(\) => \([\s\S]*initialSessionState\?\.browse\?\.selectedSkin/);
  assert.match(skinsPage, /onBrowsePreviewSelectionChange=/);
});

test("shared preview uses Browse inputs only while Browse is active", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");

  assert.match(skinsPage, /tab === "browse"[\s\S]{0,180}browsePreviewDescriptor/);
});

test("Browse preview callbacks stay stable across Skins parent renders", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const browserProps = skinsPage.slice(skinsPage.indexOf("<MosaicaryBrowser"));

  assert.match(skinsPage, /const stableUpdateSavedSkinModel = useCallback\(/);
  assert.match(skinsPage, /const stableSaveBrowseSkin = useCallback\(/);
  assert.match(skinsPage, /const stableApplyBrowseSkinForAccount = useCallback\(/);
  assert.match(browserProps, /onSavedSkinModelChange=\{stableUpdateSavedSkinModel\}/);
  assert.match(browserProps, /onSave=\{stableSaveBrowseSkin\}/);
  assert.match(browserProps, /onApply=\{stableApplyBrowseSkinForAccount\}/);
  assert.match(browserProps, /onSignIn=\{stableSignIn\}/);
});

test("equivalent Skins session publications preserve parent state identity", () => {
  const retainSkinsSessionState = skinsSessionStateModule?.retainSkinsSessionState;
  assert.equal(typeof retainSkinsSessionState, "function");

  const current = {
    tab: "browse",
    view: "grid",
    query: "",
    savedExpanded: true,
    defaultsExpanded: true,
    canHibernate: false,
    browse: {
      query: "creeper",
      searchMode: "skins",
      sort: "popular",
      selectedTags: ["green"],
      page: 2,
      scrollTop: 840,
      selectedSkin: { id: "ABCDEFGHIJKL", name: "Creeper" },
      canHibernate: true,
    },
  };
  const equivalent = {
    ...current,
    browse: { ...current.browse, selectedTags: [...current.browse.selectedTags], selectedSkin: { ...current.browse.selectedSkin } },
  };

  assert.equal(retainSkinsSessionState(current, equivalent), current);
  assert.deepEqual(
    retainSkinsSessionState(current, { ...current, query: "alex" }),
    { ...current, query: "alex" },
  );
  assert.notEqual(
    retainSkinsSessionState(current, { ...current, browse: { ...current.browse, query: "enderman" } }),
    current,
  );
});

test("Browse presentation changes do not recreate the shared renderer", () => {
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");

  assert.doesNotMatch(preview, /},\s*\[browsePreview\]\);/);
});

test("preview height changes recalibrate only the untouched default camera zoom", () => {
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");

  assert.match(preview, /let previousCanvasHeight = Math\.max\(1,\s*container\.clientHeight\)/);
  assert.match(preview, /let defaultCameraDistance = viewer\.camera\.position\.distanceTo\(viewer\.controls\.target\)/);
  assert.match(preview, /const nextZoom = getSkinPreviewZoom\(/);
  assert.match(preview, /const currentCameraDistance = viewer\.camera\.position\.distanceTo\(viewer\.controls\.target\)/);
  assert.match(preview, /Math\.abs\(currentCameraDistance - defaultCameraDistance\) < 0\.01/);
  assert.match(preview, /viewer\.zoom = nextZoom/);
  assert.doesNotMatch(preview, /if \(!browsePreview && height !== previousCanvasHeight\)/);
});

test("Browse camera zoom preserves the approved apparent model size as its canvas expands", async () => {
  const layout = await import("../src/features/skins/preview-layout.ts").catch(() => null);
  assert.ok(layout, "preview layout helper is available");
  assert.ok(Math.abs(layout.getSkinPreviewZoom(823, 706) - 0.86) < 1e-12);
  assert.ok(Math.abs(layout.getSkinPreviewZoom(823, 823) - 0.7284166610283909) < 1e-12);
});

test("Skins header is shared and Browse selection details overlay the preview", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  const detailsStyle = theme.match(/\.app-shell \.skin-preview-panel-browse \.mosaicary-selected-details\s*\{([^}]+)\}/s)?.[1] ?? "";

  assert.doesNotMatch(skinsPage, /skins-page-browse/);
  assert.doesNotMatch(theme, /\.main-content > \.skins-page-browse|\.skins-page-browse \.skins-heading/);
  assert.doesNotMatch(theme, /\.main-content > \.skins-page:not\(\.skins-page-browse\) \.skins-(?:heading p|tabs)/);
  assert.match(skinsPage, /className="skins-heading-brand"[\s\S]*t\("skins\.poweredBy"\)/);
  assert.match(theme, /\.app-shell \.skin-preview-panel\s*\{[^}]*position:\s*relative/s);
  assert.match(detailsStyle, /position:\s*absolute/);
  assert.match(detailsStyle, /bottom:\s*10px/);
  assert.doesNotMatch(detailsStyle, /border-top:\s*1px solid var\(--border\)|background:\s*#0b0b0b/);
  assert.match(browser, /className=\{`mosaicary-apply-button/);
  assert.match(browser, /className="mosaicary-original-link"/);
});

test("skin tab transition waits for data, preview, and minimum duration readiness", async () => {
  const transitions = await import("../src/features/skins/tab-transition.ts").catch(() => null);
  assert.ok(transitions, "skin tab transition state is available");
  let state = transitions.initialSkinTabTransitionState;
  state = transitions.reduceSkinTabTransition(state, { type: "begin", tab: "browse", transitionId: 1 });
  state = transitions.reduceSkinTabTransition(state, { type: "dataReady", transitionId: 1 });
  assert.equal(transitions.isSkinTabTransitionComplete(state), false);
  state = transitions.reduceSkinTabTransition(state, { type: "previewReady", transitionId: 1 });
  assert.equal(transitions.isSkinTabTransitionComplete(state), false);
  state = transitions.reduceSkinTabTransition(state, { type: "durationElapsed", transitionId: 1 });
  assert.equal(transitions.isSkinTabTransitionComplete(state), true);
});

test("stale skin tab readiness and duration events cannot complete a newer transition", async () => {
  const transitions = await import("../src/features/skins/tab-transition.ts").catch(() => null);
  assert.ok(transitions, "skin tab transition state is available");
  let state = transitions.reduceSkinTabTransition(
    transitions.initialSkinTabTransitionState,
    { type: "begin", tab: "my-skins", transitionId: 1 },
  );
  state = transitions.reduceSkinTabTransition(state, { type: "begin", tab: "capes", transitionId: 2 });
  const currentState = state;
  for (const type of ["dataReady", "previewReady", "durationElapsed"]) {
    state = transitions.reduceSkinTabTransition(state, { type, transitionId: 1 });
  }
  assert.deepEqual(state, currentState);
  assert.equal(transitions.isSkinTabTransitionComplete(state), false);
});

test("skin tab transition duration follows reduced motion and animation intensity", async () => {
  const transitions = await import("../src/features/skins/tab-transition.ts").catch(() => null);
  assert.ok(transitions, "skin tab transition duration is available");
  const duration = transitions.getSkinTabTransitionDurationMs;
  assert.equal(duration({ reducedMotion: false, systemReducedMotion: false, animationIntensity: "full", spinnerDurationMs: 900 }), 900);
  assert.equal(duration({ reducedMotion: true, systemReducedMotion: false, animationIntensity: "full", spinnerDurationMs: 900 }), 0);
  assert.equal(duration({ reducedMotion: false, systemReducedMotion: true, animationIntensity: "full", spinnerDurationMs: 900 }), 0);
  assert.equal(duration({ reducedMotion: false, systemReducedMotion: false, animationIntensity: "reduced", spinnerDurationMs: 900 }), 0);
  assert.equal(duration({ reducedMotion: false, systemReducedMotion: false, animationIntensity: "off", spinnerDurationMs: 900 }), 0);
});

test("Capes preview readiness waits for its active cape rendering resources", () => {
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");
  assert.match(preview, /readyPreviewInput === previewInput && readyCapePreviewInput === capePreviewInput/);
  assert.match(preview, /setReadyCapePreviewInput\(capePreviewInput\)/);
});

test("pending preview resources invalidate readiness from an earlier Cape selection", async () => {
  const transitions = await import("../src/features/skins/tab-transition.ts").catch(() => null);
  assert.ok(transitions, "skin tab transition state is available");
  let state = transitions.reduceSkinTabTransition(
    transitions.initialSkinTabTransitionState,
    { type: "begin", tab: "capes", transitionId: 1 },
  );
  state = transitions.reduceSkinTabTransition(state, { type: "previewReady", transitionId: 1 });
  assert.equal(state.previewReady, true);

  state = transitions.reduceSkinTabTransition(state, { type: "previewPending", transitionId: 1 });

  assert.equal(state.previewReady, false);
  assert.equal(transitions.isSkinTabTransitionComplete(state), false);
});

test("Browse player mode settles initial readiness after its active lookup or empty state", () => {
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  assert.match(browser, /if \(searchMode !== "player"\) return;[\s\S]*?if \(!debouncedQuery\) \{[\s\S]*?settleInitialLoad\(\)/);
  assert.match(browser, /if \(active && playerSequenceRef\.current === sequence\) \{[\s\S]*?setPlayerLoading\(false\);[\s\S]*?settleInitialLoad\(\)/);
});

test("active skin tab clicks do not transition and the in-content status is non-modal", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  const capes = readFileSync(new URL("../src/components/skins/CapeLibrarySection.tsx", import.meta.url), "utf8");
  assert.match(skinsPage, /if \(nextTab === tab\) return/);
  assert.match(skinsPage, /onClick=\{\(\) => handleTabChange\(id\)\}/);
  assert.match(skinsPage, /onPreviewPending={reportTabPreviewPending}/);
  assert.match(preview, /onPreviewPending\?\.\(\)/);
  assert.match(skinsPage, /role="status"[\s\S]*className="skin-loading-block"/);
  assert.doesNotMatch(skinsPage, /aria-modal="true"/);
  assert.doesNotMatch(skinsPage, /skins-tab-transition/);
  assert.match(skinsPage, /transitionLoading=\{tabPanelTransitionLoading\}/);
  assert.match(skinsPage, /tabPanelTransitionLoading \? \([\s\S]*?t\("skins\.loading"\)/);
  assert.match(browser, /transitionLoading \? \([\s\S]*?t\("skins\.browse\.loadingSkins"\)/);
  assert.match(capes, /transitionLoading \? \([\s\S]*?t\("capes\.loading"\)/);
  assert.doesNotMatch(theme, /\.skins-tab-transition/);
  assert.match(theme, /\.skins-panel-reveal\s*\{[^}]*animation:/s);
  assert.match(theme, /\.app-shell\[data-animation-intensity="reduced"\][\s\S]*?\.skin-loading-block/);
  assert.match(theme, /\.app-shell\[data-animation-intensity="off"\][\s\S]*?\.skin-loading-block/);
});

test("skin texture changes fade the existing canvas after real texture application", () => {
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");
  assert.match(preview, /getMotionDurationMs\("fast"\)/);
  assert.match(preview, /canvas\.animate\(/);
  assert.match(preview, /Promise\.resolve\(viewer\.loadSkin\(image/);
  assert.match(preview, /previewAnimationRef\.current\?\.cancel\(\)/);
  assert.equal((preview.match(/new SkinViewer\(/g) ?? []).length, 1);
});

test("cape preview defaults rotate in cape mode with the system no-cape selection", () => {
  assert.deepEqual(DEFAULT_CAPE_PREVIEW_SETTINGS, {
    mode: "cape",
    flying: false,
    autoRotate: true,
    rotationSpeed: 0.5,
  });
  assert.equal(NO_CAPE_ID, "system:no-cape");
});

test("skin search is case-insensitive, trims input, and preserves the empty query", () => {
  assert.deepEqual(filterSkinEntries(skins, "  SKY "), [skins[1]]);
  assert.deepEqual(filterSkinEntries(skins, ""), skins);
  assert.deepEqual(filterSkinEntries(skins, "missing"), []);
});

test("default skin search filters bundled entries case-insensitively", () => {
  const defaults = [
    { id: "default-steve", name: "Steve", model: "auto-detect", textureUrl: "/steve.png" },
    { id: "default-alex", name: "Alex", model: "auto-detect", textureUrl: "/alex.png" },
  ];
  assert.deepEqual(filterDefaultSkins(defaults, "  alex "), [defaults[1]]);
  assert.deepEqual(filterDefaultSkins(defaults, ""), defaults);
  assert.deepEqual(filterDefaultSkins(defaults, "missing"), []);
});

test("skin names are derived safely from Windows and POSIX paths", () => {
  assert.equal(getSkinNameFromPath("C:\\skins\\Night.png"), "Night");
  assert.equal(getSkinNameFromPath("/skins/Blue.PNG"), "Blue");
  assert.equal(getSkinNameFromPath(""), "Imported skin");
});

test("skin model labels preserve explicit and auto-detected arm models", () => {
  assert.equal(getSkinModelLabel("classic"), "Classic");
  assert.equal(getSkinModelLabel("slim"), "Slim");
  assert.equal(getSkinModelLabel("auto-detect"), "Auto-detect");
});

test("Minecraft Java username validation trims and accepts only supported names", () => {
  assert.equal(validateMinecraftUsername("  Notch "), null);
  assert.equal(validateMinecraftUsername("Player_123"), null);
  assert.match(validateMinecraftUsername("ab"), /3-16/);
  assert.match(validateMinecraftUsername("bad-name"), /3-16/);
  assert.match(validateMinecraftUsername("a name"), /3-16/);
  assert.match(validateMinecraftUsername("a".repeat(17)), /3-16/);
});

test("Mosaicary requests use documented query, sort, tags, and pagination parameters", () => {
  const url = new URL(buildMosaicarySkinsUrl({
    query: "  blue hoodie ",
    sort: "week",
    tags: ["blue", "hoodie"],
    page: 2,
    per: 48,
  }));
  assert.equal(url.origin, "https://mosaicary.com");
  assert.equal(url.pathname, "/api/skins");
  assert.equal(url.searchParams.get("q"), "blue hoodie");
  assert.equal(url.searchParams.get("sort"), "new");
  assert.equal(url.searchParams.get("tag"), "blue,hoodie");
  assert.equal(url.searchParams.get("size"), "64");
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("per"), "48");
  assert.equal(new URL(buildMosaicarySkinsUrl({ query: "", sort: "popular", tags: [], page: 1, per: 500 })).searchParams.get("per"), "100");
});

test("Mosaicary skin parsing keeps only safe, attributed Mosaicary assets", () => {
  const skin = {
    id: "9kPQ3TKUhrI8",
    name: "Blue hoodie",
    arms: "slim",
    width: 64,
    height: 64,
    png: "https://mosaicary.com/api/skins/9kPQ3TKUhrI8.png",
    preview: "https://mosaicary.com/api/models/9kPQ3TKUhrI8/preview?v=1",
    front: "https://mosaicary.com/api/skins/9kPQ3TKUhrI8/front.png?v=1",
    render: "https://mosaicary.com/api/skins/9kPQ3TKUhrI8/render.png?v=1",
    page: "https://mosaicary.com/models/9kPQ3TKUhrI8",
    author: { name: "Artist", url: "https://example.com/artist" },
    publisher: { name: "Publisher", page: "https://mosaicary.com/u/AbCdEf123456" },
    license: "cc-by",
    tags: ["blue", "hoodie"],
    likes: 12,
    downloads: 340,
    published: "2026-11-09T11:00:00.000Z",
    found: false,
  };
  const parsed = parseMosaicarySkinPage({ skins: [skin, { ...skin, id: "unsafe", render: "https://evil.example/render.png" }], page: 1, per: 48, total: 2, pages: 1 });
  assert.equal(parsed.skins.length, 1);
  assert.equal(parsed.skins[0].author?.name, "Artist");
  assert.equal(parsed.skins[0].author?.url, "https://mosaicary.com/models/9kPQ3TKUhrI8");
  assert.equal(parsed.skins[0].publisher?.name, "Publisher");
  assert.equal(parsed.skins[0].likes, 12);
  assert.equal(parsed.skins[0].license, "cc-by");
  assert.deepEqual(parseMosaicarySkinTags({ tags: [{ tag: "blue", count: 37 }, { tag: "", count: 2 }, { tag: "bad", count: -1 }] }), [
    { tag: "blue", count: 37 },
  ]);
});

test("Today and This week use published timestamps without fabricating totals", () => {
  const now = new Date(2026, 10, 10, 12).getTime();
  const items = [
    { published: new Date(2026, 10, 10, 11).toISOString() },
    { published: new Date(2026, 10, 9, 11).toISOString() },
    { published: new Date(2026, 10, 8, 11).toISOString() },
    { published: null },
  ];
  assert.equal(filterMosaicaryByPublishedDate(items, "today", now).length, 1);
  assert.equal(filterMosaicaryByPublishedDate(items, "week", now).length, 2);
  assert.equal(filterMosaicaryByPublishedDate(items, "newest", now).length, 4);
});

test("Browse, Saved, and Default skin cards remain selectable without plus icons", () => {
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  const libraryCard = readFileSync(new URL("../src/components/skins/SkinLibraryCard.tsx", import.meta.url), "utf8");
  assert.match(browser, /className="mosaicary-skin-select"[^>]*onClick=\{\(\) => void selectMosaicarySkin\(skin\)\}/);
  assert.doesNotMatch(browser, /mosaicary-popularity|<Download/);
  assert.match(browser, /mosaicary-selection-indicator/);
  assert.doesNotMatch(browser, /mosaicary-add-skin|<Plus/);
  assert.match(libraryCard, /className="skin-card-select"[\s\S]*onClick=\{onSelect\}/);
  assert.doesNotMatch(libraryCard, /skin-card-quick-select|<Plus/);
});

test("Saved Skin action menu stays on active cards while Default Skin cards omit it", () => {
  const card = readFileSync(new URL("../src/components/skins/SkinLibraryCard.tsx", import.meta.url), "utf8");
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const defaultCards = skinsPage.slice(skinsPage.indexOf("filteredDefaultSkins.map"), skinsPage.indexOf("filteredDefaultSkins.length === 0"));

  assert.match(card, /{onMenuToggle \? \(/);
  assert.match(card, /className=\{`skin-card[\s\S]*onMenuToggle \? " has-menu"/);
  assert.match(card, /active \? <span className="skin-card-applied" aria-hidden="true"><Check size=\{15\} \/><\/span> : null/);
  assert.doesNotMatch(card, /active\s*&&\s*onMenuToggle/);
  assert.doesNotMatch(theme, /skin-card-quick-select/);
  assert.match(theme, /\.app-shell \.skin-card-applied\s*\{[^}]*top:\s*7px;[^}]*right:\s*7px;[^}]*border-radius:\s*50%/s);
  assert.match(theme, /\.app-shell \.skin-card-menu-trigger\s*\{[^}]*top:\s*auto;[^}]*bottom:\s*7px;[^}]*right:\s*7px;[^}]*z-index:\s*5/s);
  assert.match(theme, /\.app-shell \.skin-card-menu-trigger\s*\{[^}]*pointer-events:\s*none/s);
  assert.match(theme, /\.app-shell \.skin-card:hover \.skin-card-menu-trigger/);
  assert.doesNotMatch(defaultCards, /onMenuToggle|menuExpanded/);
  assert.match(skinsPage, /role="menuitem" onClick=\{\(\) => startRename\(activeMenuSkinId\)\}>\{t\("skins\.rename"\)\}/);
  assert.match(skinsPage, /role="menuitem" className="danger" onClick=\{\(\) => \{ setRemoveSkinId\(activeMenuSkinId\)/);
});

test("Applied cards prioritize the green treatment over selected styling", () => {
  const card = readFileSync(new URL("../src/components/skins/SkinLibraryCard.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const cardRule = theme.match(/\.app-shell \.skin-card\s*\{([^}]+)\}/s)?.[1] ?? "";

  assert.match(card, /selected && !active/);
  assert.doesNotMatch(card, /skin-card-quick-select|<Plus/);
  assert.equal((card.match(/<Check\b/g) ?? []).length, 1);
  assert.match(cardRule, /transition:\s*border-color var\(--transition-control\), background-color var\(--transition-control\), transform var\(--transition-control\)/);
  assert.match(theme, /\.app-shell \.skin-card\[data-active="true"\]\s*\{[^}]*border:\s*2px solid var\(--success\)/s);
  assert.match(theme, /\.app-shell \.skin-card\.has-menu \.skin-card-name\s*\{[^}]*padding-right:/s);
});

test("Saved Skin model editing updates persisted metadata without replacing the texture", () => {
  const card = readFileSync(new URL("../src/components/skins/SkinLibraryCard.tsx", import.meta.url), "utf8");
  const preview = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const service = readFileSync(new URL("../src-tauri/src/skins.rs", import.meta.url), "utf8");
  assert.doesNotMatch(card, /Pencil|skin-card-model-edit-trigger|skin-model-edit-popover/);
  assert.match(preview, /className="skin-preview-model-edit-trigger"/);
  assert.match(preview, /t\("skins\.preview\.editModelAria"/);
  assert.match(preview, /t\("skins\.preview\.wideClassic"\)/);
  assert.match(preview, /t\("skins\.preview\.slimAlex"\)/);
  assert.match(skinsPage, /browsePreviewDescriptor\.modelEditName : selectedSkin\?\.name \?\? null/);
  assert.match(skinsPage, /updateSavedSkinModel\(selectedSkin\.id, model\) : undefined/);
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  assert.match(browser, /modelEditName:\s*activeSavedEntry\?\.name \?\? null/);
  assert.match(service, /pub fn set_skin_model\(/);
  assert.match(service, /metadata\.skins\[index\]\.model = model/);
  const modelUpdate = service.slice(service.indexOf("pub fn set_skin_model"), service.indexOf("pub fn apply_offline_skin"));
  assert.doesNotMatch(modelUpdate, /write_skin_asset|fs::write/);
});

test("Mosaicary Browse keeps the preview focused and provider credit in the heading", () => {
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const previewDetails = browser.slice(browser.indexOf("<div className=\"mosaicary-selected-details\">"), browser.indexOf("<section className=\"mosaicary-browser-panel\""));
  assert.match(skinsPage, /className="skins-heading-brand"[\s\S]*t\("skins\.poweredBy"\)/);
  assert.doesNotMatch(previewDetails, /mosaicary-skin-metadata|mosaicary-credit|mosaicary-powered|mosaicary-license/);
  assert.match(previewDetails, /className="mosaicary-skin-identity"/);
  assert.match(previewDetails, /mosaicary-apply-button/);
  assert.match(previewDetails, /className="mosaicary-original-link"/);
});

test("Saved skin cards omit creator bylines while saved Mosaicary attribution remains persisted", () => {
  const card = readFileSync(new URL("../src/components/skins/SkinLibraryCard.tsx", import.meta.url), "utf8");
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const model = readFileSync(new URL("../src/features/skins/model.ts", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  assert.doesNotMatch(card, /skin-card-attribution|ExternalLink|attribution\.page/);
  assert.match(card, /className="skin-card-name">\{name\}/);
  assert.doesNotMatch(card, /skin-card-quick-select|<Plus/);
  assert.match(skinsPage, /author: selection\.skin\.author\?\.name \?\? null/);
  assert.match(skinsPage, /publisher: selection\.skin\.publisher\?\.name \?\? null/);
  assert.match(skinsPage, /page: selection\.skin\.page/);
  assert.match(skinsPage, /license: selection\.skin\.license/);
  assert.match(model, /author\?: string \| null/);
  assert.match(model, /publisher\?: string \| null/);
  assert.doesNotMatch(theme, /skin-card-attribution/);
  assert.match(theme, /padding: 7px 48px 7px 10px/);
});

test("Browse skin application state confirms success, retains failures, and resets on selection", () => {
  const selected = reduceSkinApplicationState(initialSkinApplicationState, { type: "select", selectionKey: "account:skin-a" });
  const applying = reduceSkinApplicationState(selected, { type: "start", selectionKey: "account:skin-a" });
  assert.equal(reduceSkinApplicationState(applying, { type: "start", selectionKey: "account:skin-a" }), applying);
  const applied = reduceSkinApplicationState(applying, { type: "success", selectionKey: "account:skin-a", skinId: "saved-a" });
  assert.equal(applied.phase, "applied");
  assert.equal(applied.appliedSkinId, "saved-a");

  const retryState = reduceSkinApplicationState(applying, { type: "failure", selectionKey: "account:skin-a", error: "Minecraft session expired." });
  assert.equal(retryState.phase, "failed");
  assert.match(retryState.error, /expired/);
  assert.equal(reduceSkinApplicationState(retryState, { type: "select", selectionKey: "account:skin-b" }).phase, "idle");
  assert.equal(reduceSkinApplicationState(applying, { type: "success", selectionKey: "account:skin-b", skinId: "saved-b" }), applying);
});

test("Microsoft application success shares a 3, 2, 1 countdown and enforces the request interval", () => {
  const cooldown = new MicrosoftApplicationCooldownManager();
  assert.equal(cooldown.tryBegin("microsoft-a", 100), true);
  assert.equal(cooldown.tryBegin("microsoft-a", 101), false);
  cooldown.complete("microsoft-a", { kind: "success" }, 200);

  assert.equal(cooldown.snapshot("microsoft-a", 200).message, "SKIN_COOLDOWN_WAIT");
  assert.equal(cooldown.snapshot("microsoft-a", 1_200).message, "SKIN_COOLDOWN_WAIT");
  assert.equal(cooldown.snapshot("microsoft-a", 2_200).message, "SKIN_COOLDOWN_WAIT");
  assert.equal(cooldown.tryBegin("microsoft-a", 3_199), false);
  assert.equal(cooldown.snapshot("microsoft-a", 3_200).message, null);
  assert.equal(cooldown.tryBegin("microsoft-a", 3_200), true);
});

test("HTTP 429 Retry-After extends the same account cooldown", () => {
  const cooldown = new MicrosoftApplicationCooldownManager();
  assert.equal(cooldown.tryBegin("microsoft-a", 0), true);
  cooldown.complete("microsoft-a", { kind: "rate-limited", retryAfterMs: 12_000 }, 250);

  assert.equal(cooldown.snapshot("microsoft-a", 250).message, "SKIN_COOLDOWN_WAIT");
  assert.equal(cooldown.snapshot("microsoft-a", 10_250).message, "SKIN_COOLDOWN_WAIT");
  assert.equal(cooldown.snapshot("microsoft-a", 12_250).blocked, false);
});

test("a profile-refresh 429 shares its server wait across application actions for that account", () => {
  const cooldown = new MicrosoftApplicationCooldownManager();
  cooldown.noteRateLimit("microsoft-a", 12_000, 500);

  assert.equal(cooldown.snapshot("microsoft-a", 500).message, "SKIN_COOLDOWN_WAIT");
  assert.equal(cooldown.tryBegin("microsoft-a", 501), false);
  assert.equal(cooldown.snapshot("microsoft-b", 501).blocked, false);
});

test("an application failure still observes the minimum interval before another request", () => {
  const cooldown = new MicrosoftApplicationCooldownManager();
  assert.equal(cooldown.tryBegin("microsoft-a", 0), true);
  cooldown.complete("microsoft-a", { kind: "failure" }, 500);

  assert.equal(cooldown.snapshot("microsoft-a", 500).message, "SKIN_COOLDOWN_WAIT");
  assert.equal(cooldown.tryBegin("microsoft-a", 2_999), false);
  assert.equal(cooldown.tryBegin("microsoft-a", 3_000), true);
});

test("one in-flight application blocks duplicates across sections while account cooldowns stay scoped", () => {
  const cooldown = new MicrosoftApplicationCooldownManager();
  assert.equal(cooldown.tryBegin("microsoft-a", 0), true);
  assert.equal(cooldown.tryBegin("microsoft-a", 1), false);
  assert.equal(cooldown.tryBegin("microsoft-b", 1), false);
  assert.equal(cooldown.snapshot("microsoft-a", 1).applying, true);
  assert.equal(cooldown.snapshot("microsoft-b", 1).applying, false);
  cooldown.complete("microsoft-a", { kind: "success" }, 2);
  assert.equal(cooldown.snapshot("microsoft-b", 2).message, null);
  assert.equal(cooldown.snapshot("microsoft-a", 2).message, "SKIN_COOLDOWN_WAIT");
});

test("Minecraft Services rate-limit errors preserve the actual endpoint and retry duration", () => {
  const error = new Error(
    'Minecraft is rate limiting profile refresh requests at https://api.minecraftservices.com/minecraft/profile. FABLE_RATE_LIMIT:{"endpoint":"https://api.minecraftservices.com/minecraft/profile","retryAfterMs":12000}',
  );

  assert.deepEqual(parseMinecraftRateLimitError(error), {
    endpoint: "https://api.minecraftservices.com/minecraft/profile",
    retryAfterMs: 12_000,
    message: "MINECRAFT_RATE_LIMIT",
  });
  assert.equal(parseMinecraftRateLimitError(new Error("Skin image is invalid.")), null);
});

test("Skins, Capes, and Browse share one application cooldown and guarded request runner", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const capeSection = readFileSync(new URL("../src/components/skins/CapeLibrarySection.tsx", import.meta.url), "utf8");
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");

  assert.match(skinsPage, /new MicrosoftApplicationCooldownManager\(\)/);
  assert.match(skinsPage, /window\.setInterval\(/);
  assert.match(skinsPage, /applicationCooldown=\{applicationCooldown\}/g);
  assert.match(skinsPage, /runMicrosoftApplication/);
  assert.match(capeSection, /runMicrosoftApplication\(/);
  assert.match(capeSection, /applicationCooldown\.message/);
  assert.match(browser, /applicationCooldown\.message/);
  assert.match(browser, /applicationCooldown\.blocked/);
});

test("skin Apply button asks for a skin when an account has no selection", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  assert.match(skinsPage, /!accountId\s*\?\s*t\("skins\.apply\.selectAccount"\)\s*:\s*!currentSkinSelectionKey\s*\?\s*t\("skins\.apply\.selectSkin"\)/);
});

test("Offline accounts can apply locally while Microsoft uploads require a verified profile", () => {
  const offline = {
    id: "123e4567-e89b-12d3-a456-426614174000",
    username: "Player",
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    accountType: "offline",
  };
  const microsoft = {
    id: "microsoft-id",
    displayName: "Player",
    accountType: "microsoft",
    minecraftProfile: { id: "0123456789abcdef0123456789abcdef", name: "Player", avatarUrl: null },
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  };
  assert.equal(getSkinApplicationMode(offline, true), "offline");
  assert.equal(getSkinApplicationMode(microsoft, true), "microsoft");
  assert.equal(getSkinApplicationMode({ ...microsoft, requiresReauthentication: true }, true), "unavailable");
  assert.equal(getSkinApplicationMode({ ...microsoft, minecraftProfile: null }, true), "unavailable");
  assert.equal(getSkinApplicationMode({ ...offline, username: "bad name" }, true), "unavailable");
  assert.equal(getSkinApplicationMode(offline, false), "unavailable");
});

test("Offline application is confirmed only when returned active and selected references match", () => {
  const library = (activeOfflineSkinId, activeOfflineDefaultSkinId = null, selectedSkinId = null, selectedDefaultSkinId = null) => ({
    skins: [],
    selectedSkinId,
    selectedDefaultSkinId,
    activeOfflineSkinId,
    activeOfflineDefaultSkinId,
  });

  assert.equal(isOfflineSkinConfirmed(library("new-skin", null, "new-skin"), "new-skin", null), true);
  assert.equal(isOfflineSkinConfirmed(library("new-skin", null, "old-skin"), "new-skin", null), false);
  assert.equal(isOfflineSkinConfirmed(library("old-skin", null, "new-skin"), "new-skin", null), false);
  assert.equal(isOfflineSkinConfirmed(library(null, "default-alex", null, "default-alex"), null, "default-alex"), true);
  assert.equal(isOfflineSkinConfirmed(library("old-skin", null, null, "default-alex"), null, "default-alex"), false);
  assert.equal(isOfflineSkinConfirmed(library(null), null, null), false);
});

test("skin selection never changes Offline active state; explicit apply owns that write", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const rust = readFileSync(new URL("../src-tauri/src/skins.rs", import.meta.url), "utf8");
  const savedSelectionHandler = skinsPage.slice(skinsPage.indexOf("const selectSkin"), skinsPage.indexOf("const updateSavedSkinModel"));
  const defaultSelectionHandler = skinsPage.slice(skinsPage.indexOf("const selectDefaultSkin"), skinsPage.indexOf("const saveRename"));
  const savedSelectionCommand = rust.slice(rust.indexOf("pub fn select_skin("), rust.indexOf("pub fn select_default_skin("));
  const defaultSelectionCommand = rust.slice(rust.indexOf("pub fn select_default_skin("), rust.indexOf("pub fn set_skin_model("));
  const offlineApplyCommand = rust.slice(rust.indexOf("pub fn apply_offline_skin("), rust.indexOf("pub fn rename_skin("));

  assert.doesNotMatch(savedSelectionHandler, /apply_offline_skin|apply_minecraft_skin/);
  assert.doesNotMatch(defaultSelectionHandler, /apply_offline_skin|apply_minecraft_default_skin/);
  assert.doesNotMatch(savedSelectionCommand, /set_active_offline_skin|active_offline_skin_id\s*=/);
  assert.doesNotMatch(defaultSelectionCommand, /set_active_offline_skin|active_offline_default_skin_id\s*=/);
  assert.match(offlineApplyCommand, /set_offline_skin_as_applied\(/);
});

test("Offline Browse apply persists the account skin used on the next Fable launch", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const skinsService = readFileSync(new URL("../src-tauri/src/skins.rs", import.meta.url), "utf8");
  const launch = readFileSync(new URL("../src-tauri/src/minecraft/launch.rs", import.meta.url), "utf8");
  const appearance = readFileSync(new URL("../src-tauri/src/minecraft/offline_appearance.rs", import.meta.url), "utf8");
  const applyOffline = skinsPage.slice(skinsPage.indexOf("const applyOfflineSkin"), skinsPage.indexOf("const applyBrowseSkin ="));
  const browseApply = skinsPage.slice(skinsPage.indexOf("const applyBrowseSkinForAccount"), skinsPage.indexOf("const applySelectedLibrarySkin"));
  const activeTextureResolver = skinsService.slice(skinsService.indexOf("pub(crate) fn local_appearance_textures"), skinsService.indexOf("fn profile_directory_name"));

  assert.match(browseApply, /applyOfflineSkin\(activeAccount\.id, skin\.id, null\)/);
  assert.match(applyOffline, /invoke<SkinLibrary>\("apply_offline_skin"/);
  assert.ok(applyOffline.indexOf("isOfflineSkinConfirmed(updated, skinId, defaultSkinId)") < applyOffline.indexOf("setLibrary(updated)"));
  assert.match(applyOffline, /setLibrary\(updated\)/);
  assert.match(applyOffline, /Skin is set for the next Fable-managed launch/);
  assert.match(launch, /prepare_instance_appearance\([\s\S]*&profile/);
  assert.match(appearance, /local_appearance_textures\(app, profile\)/);
  assert.match(activeTextureResolver, /let account_id = &profile\.account_id/);
  assert.match(activeTextureResolver, /active_offline_skin_id/);
  assert.match(activeTextureResolver, /active_offline_default_skin_id/);
});

test("Microsoft bundled defaults remain in Default Skins during apply and profile refresh", () => {
  const rust = readFileSync(new URL("../src-tauri/src/skins.rs", import.meta.url), "utf8");
  const profileRefresh = rust.slice(rust.indexOf("pub async fn get_minecraft_profile_skin("), rust.indexOf("pub async fn get_minecraft_profile_avatar("));
  const defaultApply = rust.slice(rust.indexOf("pub async fn apply_minecraft_default_skin("), rust.indexOf("fn now_millis("));
  const defaultSavedSkin = rust.slice(rust.indexOf("fn should_persist_minecraft_skin("), rust.indexOf("#[tauri::command]\npub async fn get_minecraft_profile_skin"));

  assert.match(profileRefresh, /active_minecraft_default_skin_id\(&metadata, &rgba\)/);
  assert.match(profileRefresh, /if should_persist_minecraft_skin\(&preview\)/);
  assert.match(defaultApply, /preview\.default_skin_id = Some\(default_skin_id\.clone\(\)\)/);
  assert.match(defaultApply, /update_active_minecraft_default_skin\(/);
  assert.doesNotMatch(defaultApply, /preview\.saved_skin_id\s*=/);
  assert.match(rust, /active_minecraft_default_skin_sha256/);
  assert.match(rust, /fn active_minecraft_default_skin_id\(metadata: &SkinMetadata, rgba: &\[u8\]\)/);
  assert.match(defaultSavedSkin, /preview\.default_skin_id\.is_none\(\)/);
  assert.match(defaultApply, /previous_skin_for_persistence/);
});

test("Offline selection synchronization leaves Microsoft skin application unchanged", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const microsoftApply = skinsPage.slice(skinsPage.indexOf("const applyMinecraftSkin"), skinsPage.indexOf("const applyMinecraftDefaultSkin"));
  const microsoftBrowse = skinsPage.slice(skinsPage.indexOf("const applyBrowseSkin ="), skinsPage.indexOf("const applyBrowseSkinForAccount"));

  assert.match(microsoftApply, /invoke<MinecraftSkinPreview>\("apply_minecraft_skin"/);
  assert.match(microsoftBrowse, /applyMinecraftSkin\(/);
  assert.doesNotMatch(microsoftApply, /apply_offline_skin|isOfflineSkinConfirmed/);
  assert.doesNotMatch(microsoftBrowse, /applyOfflineSkin/);
});

test("Browse keeps Microsoft uploads verified and supports local Offline application", () => {
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  const rust = readFileSync(new URL("../src-tauri/src/skins.rs", import.meta.url), "utf8");
  const offlineAppearance = readFileSync(new URL("../src-tauri/src/minecraft/offline_appearance.rs", import.meta.url), "utf8");
  const applicationState = readFileSync(new URL("../src/features/skins/application-state.ts", import.meta.url), "utf8");
  assert.match(applicationState, /isUsableAccount\(account\)/);
  assert.match(applicationState, /account\.accountType === "offline"/);
  assert.match(applicationState, /return "microsoft"/);
  assert.match(browser, /getSkinApplicationMode\(activeAccount, isTauri\(\)\)/);
  assert.match(browser, /applyInFlightRef\.current/);
  assert.match(browser, /variant=\{skinIsApplied \? "secondary" : "primary"\}/);
  assert.match(browser, /applyBusy \? t\("skins\.apply\.applying"\)/);
  assert.match(browser, /skinIsApplied \? t\("skins\.apply\.applied"\)/);
  assert.match(browser, /applyState\.phase === "failed" \? t\("skins\.apply\.retry"\)/);
  assert.match(browser, /activeMinecraftSkin\?\.savedSkinId === activeSavedEntry\.id/);
  assert.match(browser, /activeLocalSkinId === activeSavedEntry\.id/);
  assert.match(browser, /currentSelection\.preview\.textureDataUrl === activeMinecraftSkin\.textureDataUrl/);
  assert.match(browser, /requiresMicrosoftSignIn \? t\("skins\.apply\.signIn"\)/);
  assert.match(browser, /requiresAccountSelection \? t\("skins\.apply\.selectAccount"\)/);
  assert.match(browser, /let saved = activeSavedEntry/);
  assert.match(browser, /if \(!saved\) saved = await saveSelection\(selection, selectedModel\)/);
  assert.doesNotMatch(browser, /Choose Classic or Slim|Choose model/);
  assert.match(browser, /localSelectionIsActive/);
  assert.doesNotMatch(browser, /didAutoSelectRef/);
  assert.match(browser, /confirmed\.savedSkinId !== saved\.id \|\| \(saved\.model !== "auto-detect" && confirmed\.model !== saved\.model\)/);
  assert.match(skinsPage, /applyBrowseSkinForAccount = async \(skin: SkinEntry\)/);
  assert.match(skinsPage, /applyOfflineSkin\(activeAccount\.id, skin\.id, null\)/);
  assert.match(skinsPage, /selectAfterImport: false/);
  assert.match(skinsPage, /activeSkinLoading=\{profileSkinLoading \|\| \(accountType === "offline" && libraryLoading\)\}/);
  assert.match(rust, /confirmed_uploaded_skin\(&decoded\.rgba, model, refreshed\)/);
  assert.match(rust, /\.post\("https:\/\/api\.minecraftservices\.com\/minecraft\/profile\/skins"\)/);
  assert.match(rust, /pub async fn apply_minecraft_default_skin\(/);
  assert.match(rust, /matching_default_skin_id\(&decoded\.rgba, model\)/);
  assert.match(skinsPage, /apply_minecraft_default_skin/);
  assert.match(skinsPage, /apply_offline_skin/);
  assert.match(skinsPage, /activeOfflineSkinId/);
  assert.match(skinsPage, /activeOfflineDefaultSkinId/);
  const savedSelectionHandler = skinsPage.slice(skinsPage.indexOf("const selectSkin"), skinsPage.indexOf("const applyMinecraftSkin"));
  const defaultSelectionHandler = skinsPage.slice(skinsPage.indexOf("const selectDefaultSkin"), skinsPage.indexOf("const saveRename"));
  assert.doesNotMatch(savedSelectionHandler, /apply_minecraft_skin|apply_offline_skin/);
  assert.doesNotMatch(defaultSelectionHandler, /apply_minecraft_default_skin|apply_offline_skin/);
  assert.match(skinsPage, /skinApplicationPhase === "applying"/);
  assert.match(skinsPage, /skinApplicationPhase === "failed"\s*\?\s*t\("skins\.apply\.retry"\)/);
  assert.match(rust, /pub fn select_skin\(/);
  assert.match(offlineAppearance, /local_appearance_textures\(app, profile\)/);
  assert.match(rust, /Local profile appearance delivery is restricted to offline accounts\./);
  assert.match(rust, /remove_legacy_offline_cape_storage\(&skin_directory\)/);
});

test("Capes are Microsoft-only and expose no local import or management commands", () => {
  const capeSection = readFileSync(new URL("../src/components/skins/CapeLibrarySection.tsx", import.meta.url), "utf8");
  const tauriCommands = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const capeService = readFileSync(new URL("../src-tauri/src/skins.rs", import.meta.url), "utf8");
  assert.match(capeSection, /capes\.signInPrompt/);
  assert.match(capeSection, /capes\.signInHelp/);
  assert.match(capeSection, /capes\.noCapes/);
  assert.match(capeSection, /capes\.noCapesHelp/);
  assert.match(capeSection, /if \(!accountId \|\| !canLoadCapes \|\| !isTauri\(\)\)/);
  assert.match(capeSection, /libraryState\?\.accountId === accountId/);
  assert.match(capeSection, /activeAccountId\.current !== forAccountId/);
  assert.match(capeSection, /sync_minecraft_capes/);
  assert.match(capeSection, /select_cape/);
  assert.match(capeSection, /apply_cape/);
  assert.match(capeSection, /capes\.runtimeNote/);
  const capeSelectionCommand = capeService.slice(capeService.indexOf("pub async fn select_cape"), capeService.indexOf("fn valid_cape_texture_url"));
  assert.match(capeSelectionCommand, /set_selected_official_cape/);
  assert.doesNotMatch(capeSelectionCommand, /set_official_cape\(/);
  assert.match(capeService, /pub async fn apply_cape\(/);
  assert.doesNotMatch(capeSection, /pick_cape_file|import_cape|rename_cape|remove_cape|cape-import|Imported/);
  assert.doesNotMatch(tauriCommands, /skins::(pick_cape_file|discard_cape_import|import_cape|rename_cape|remove_cape)/);
  assert.doesNotMatch(capeService, /pub (async )?fn (pick_cape_file|discard_cape_import|import_cape|rename_cape|remove_cape)/);
  assert.match(capeService, /expected_minecraft_profile_id\(&app, &account_id\)/);
  assert.match(capeService, /remove_unowned_cape_assets\(&directory, &metadata\)/);
});

test("Saved and Default cards share Browse's square three-quarter skin render preset", () => {
  const renderer = readFileSync(new URL("../src/features/skins/thumbnail-renderer.ts", import.meta.url), "utf8");
  const browser = readFileSync(new URL("../src/components/skins/MosaicaryBrowser.tsx", import.meta.url), "utf8");
  const card = readFileSync(new URL("../src/components/skins/SkinLibraryCard.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  assert.match(renderer, /SKIN_CARD_RENDER_SIZE = 256/);
  assert.match(renderer, /width: SKIN_CARD_RENDER_SIZE,\s*height: SKIN_CARD_RENDER_SIZE/);
  assert.match(renderer, /SKIN_CARD_YAW = 0\.95/);
  assert.match(renderer, /SKIN_CARD_WALK_PROGRESS = 0\.05/);
  assert.match(browser, /width=\{SKIN_CARD_RENDER_SIZE\}[\s\S]*height=\{SKIN_CARD_RENDER_SIZE\}/);
  assert.doesNotMatch(card, /skin-card-quick-select|<Plus/);
  assert.match(theme, /\.app-shell \.skin-card\s*\{[^}]*height:\s*234px/s);
});

test("selected preview skin uses the active profile's selected skin thumbnail", () => {
  const library = { skins, selectedSkinId: "two" };
  assert.equal(getSelectedSkinThumbnail(library), skins[1].thumbnailDataUrl);
  assert.equal(getSelectedSkinThumbnail({ skins, selectedSkinId: null }), null);
  assert.equal(getSelectedSkinThumbnail({ skins, selectedSkinId: "missing" }), null);
});
