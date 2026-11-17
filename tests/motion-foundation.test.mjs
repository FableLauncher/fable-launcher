// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createMotionTransition,
  isMotionReduced,
  motionTokens,
  parseMotionDurationMs,
} from "../src/features/motion/tokens.ts";
import { shouldUseViewTransition, transitionView } from "../src/features/motion/viewTransitions.ts";

const foundationCss = readFileSync(new URL("../src/features/motion/foundation.css", import.meta.url), "utf8");
const themeCss = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const modalSource = readFileSync(new URL("../src/components/ui/Modal.tsx", import.meta.url), "utf8");
const dropdownSource = readFileSync(new URL("../src/components/ui/Dropdown.tsx", import.meta.url), "utf8");
const popoverSource = readFileSync(new URL("../src/components/ui/AnchoredPopover.tsx", import.meta.url), "utf8");
const accountPopoverSource = readFileSync(new URL("../src/components/layout/AccountPopover.tsx", import.meta.url), "utf8");
const notificationCenterSource = readFileSync(new URL("../src/components/layout/NotificationCenter.tsx", import.meta.url), "utf8");
const addAccountSource = readFileSync(new URL("../src/components/layout/AddAccountView.tsx", import.meta.url), "utf8");
const instanceDialogsSource = readFileSync(new URL("../src/components/instances/InstanceDialogs.tsx", import.meta.url), "utf8");
const instanceActionMenuSource = readFileSync(new URL("../src/components/instances/InstanceActionMenu.tsx", import.meta.url), "utf8");
const libraryGroupSource = readFileSync(new URL("../src/components/instances/LibraryGroupSection.tsx", import.meta.url), "utf8");
const skinPreviewSource = readFileSync(new URL("../src/components/skins/SkinPreview.tsx", import.meta.url), "utf8");
const instanceDetailSource = readFileSync(new URL("../src/pages/InstanceDetail.tsx", import.meta.url), "utf8");
const instanceContentSource = readFileSync(new URL("../src/components/instances/InstanceContentView.tsx", import.meta.url), "utf8");

test("motion tokens centralize durations, easing, movement, and scale", () => {
  assert.equal(motionTokens.duration.fast, "var(--fable-motion-duration-fast)");
  assert.equal(motionTokens.duration.normal, "var(--fable-motion-duration-normal)");
  assert.equal(motionTokens.easing.standard, "var(--fable-motion-easing-standard)");
  assert.equal(motionTokens.distance.small, "var(--fable-motion-distance-small)");
  assert.equal(motionTokens.scale.enter, "var(--fable-motion-scale-enter)");
  assert.match(foundationCss, /--fable-motion-duration-normal:\s*180ms/);
  assert.match(foundationCss, /--fable-motion-easing-standard:\s*cubic-bezier\(/);
});

test("shared control feedback uses centralized motion timing and easing", () => {
  assert.match(themeCss, /--transition-control:\s*var\(--fable-motion-duration-fast\)\s+var\(--fable-motion-easing-standard\)/);
});

test("skin category expansion uses centralized timing without changing its grid-row animation", () => {
  const accordion = themeCss.match(/\.app-shell \.skin-section-content\s*\{([^}]+)\}/s)?.[1] ?? "";
  assert.match(accordion, /grid-template-rows:\s*0fr/);
  assert.match(accordion, /grid-template-rows var\(--fable-motion-duration-normal\) var\(--fable-motion-easing-standard\)/);
  assert.match(accordion, /opacity var\(--fable-motion-duration-fast\) var\(--fable-motion-easing-standard\)/);
  assert.doesNotMatch(accordion, /(?:180|140)ms/);
});

test("motion transitions support configurable opacity and transform properties only", () => {
  assert.equal(
    createMotionTransition({ properties: ["opacity", "transform"], duration: "normal" }),
    "opacity var(--fable-motion-duration-normal) var(--fable-motion-easing-standard), transform var(--fable-motion-transform-duration-normal) var(--fable-motion-easing-standard)",
  );
  assert.throws(
    () => createMotionTransition({ properties: ["width"], duration: "normal" }),
    /Only opacity and transform transitions are supported/,
  );
});

test("motion CSS provides reusable enter and exit states without layout animation", () => {
  assert.ok(foundationCss.includes(".fable-motion-enter"));
  assert.ok(foundationCss.includes(".fable-motion-exit"));
  assert.match(foundationCss, /translate3d/);
  assert.match(foundationCss, /--fable-motion-distance-small/);
  assert.match(foundationCss, /scale\(var\(--fable-motion-scale-enter\)\)/);
  const exitState = foundationCss.match(/\.fable-motion-exit\.is-active\s*\{([^}]+)\}/s)?.[1] ?? "";
  assert.match(exitState, /opacity:\s*0/);
  assert.match(exitState, /scale\(var\(--fable-motion-scale-exit\)\)/);
  assert.match(foundationCss, /@keyframes fable-page-enter/);
  assert.match(foundationCss, /@keyframes fable-page-exit/);
  assert.doesNotMatch(foundationCss, /transition-property:[^;]*(?:width|height|top|left|margin|padding)/);
});

test("Instance Details section replacement uses shared content entry motion", () => {
  assert.match(instanceDetailSource, /section === "Content"/);
  assert.match(instanceDetailSource, /section === "Files"/);
  assert.match(themeCss, /\.app-shell\[data-page="instances"\] \.instance-detail-panel > :is\([^}]+animation: fable-content-enter/s);
  assert.match(foundationCss, /@keyframes fable-content-enter/);
  assert.match(themeCss, /\.app-shell\[data-page="instances"\] \.instance-detail-page :is\(\.instance-files-table tbody tr, \.instance-world-row, \.instance-detail-state\)\s*\{[^}]*animation: fable-content-enter/s);
});

test("Instance Details auxiliary surfaces use Void Black theme tokens without changing Worlds", () => {
  assert.match(themeCss, /\.app-shell \.instance-detail-page\s*\{[^}]*background:\s*var\(--surface-main\)/);
  assert.match(themeCss, /\.app-shell \.instance-detail-page \.instance-files-section,\s*\.app-shell \.instance-detail-page \.instance-detail-subpage:not\(\.instance-worlds-section\)\s*\{[^}]*background:\s*var\(--surface-main\)/);
  assert.match(themeCss, /\.app-shell \.instance-overview-card,\s*\.app-shell \.instance-manage-card\s*\{[^}]*background:\s*var\(--surface-main\)/);
  assert.match(themeCss, /\.app-shell \.instance-manage-card > button\s*\{[^}]*background:\s*var\(--surface-void\)/);
  assert.match(themeCss, /\.app-shell \.instance-manage-card > button:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--surface-hover\)/);
  assert.match(themeCss, /\.app-shell \.instance-log-output\s*\{[^}]*background:\s*var\(--surface-void\)/);
  assert.match(themeCss, /\.app-shell \.instance-detail-page \.instance-detail-panel\s*\{[^}]*background:\s*#000000/);
});

test("expanded export-tree rows enter with shared content motion", () => {
  assert.match(instanceDetailSource, /node\.children\.map\(\(child\) => <ExportTreeRow/);
  assert.match(themeCss, /\.app-shell\[data-page="instances"\] \.instance-export-tree-content > \.instance-export-tree-row\s*\{[^}]*animation: fable-content-enter/s);
});

test("export-tree collapse retains an inert child group through its exit", () => {
  const childrenComponent = instanceDetailSource.slice(instanceDetailSource.indexOf("function ExportTreeChildren"), instanceDetailSource.indexOf("function ExportTreeRow"));
  const rowComponent = instanceDetailSource.slice(instanceDetailSource.indexOf("function ExportTreeRow"), instanceDetailSource.indexOf("export function InstanceDetail"));
  assert.match(childrenComponent, /useMotionPresence\(expanded, "fast"\)/);
  assert.doesNotMatch(rowComponent, /useMotionPresence/);
  assert.match(childrenComponent, /if \(!childrenPresence\.isPresent\) return null;[\s\S]*?return <div[\s\S]*?className="instance-export-tree-children fable-motion-presence fable-motion-expandable"/);
  assert.match(instanceDetailSource, /inert=\{childrenPresence\.isInert\}/);
  assert.match(themeCss, /\.app-shell \.instance-export-tree-children\s*\{[^}]*grid-template-rows:\s*1fr/s);
  assert.match(themeCss, /\.app-shell \.instance-export-tree-children\[data-motion-phase="entering"\],\s*\.app-shell \.instance-export-tree-children\[data-motion-phase="exiting"\]\s*\{[^}]*grid-template-rows:\s*0fr/s);
});

test("installed-content category and search results animate row and state replacement", () => {
  assert.match(instanceContentSource, /aria-label="Installed content type"/);
  assert.match(instanceContentSource, /className="instance-content-list-scroll"/);
  assert.match(instanceContentSource, /className="instance-content-row/);
  assert.match(themeCss, /\.app-shell\[data-page="instances"\] \.instance-detail-page \.instance-content-row,[\s\S]*?animation: fable-content-enter/);
  assert.match(themeCss, /\.app-shell\[data-page="instances"\] \.instance-detail-page \.instance-content-state/);
});

test("system and launcher reduced-motion settings remove transforms and shorten fades", () => {
  const reducedPreferenceRule = foundationCss.match(/:root\[data-reduced-motion="true"\],[\s\S]*?\{([^}]+)\}/)?.[1] ?? "";
  const animationOffRule = foundationCss.match(/:root\[data-animation-intensity="off"\]\s*\{([^}]+)\}/)?.[1] ?? "";
  const operatingSystemRule = foundationCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{([^}]+)\}/)?.[1] ?? "";
  const reducedRules = [reducedPreferenceRule, animationOffRule, operatingSystemRule];

  for (const rule of reducedRules) {
    assert.notEqual(rule, "");
    assert.match(rule, /--fable-motion-current-transform-duration:\s*0ms/);
    assert.match(rule, /--fable-motion-distance-small:\s*0px/);
    assert.match(rule, /--fable-motion-scale-enter:\s*1/);
    for (const duration of Object.keys(motionTokens.duration)) {
      assert.match(rule, new RegExp(`--fable-motion-transform-duration-${duration}:\\s*0ms`));
    }
  }

  assert.match(reducedPreferenceRule, /--fable-motion-current-duration:\s*120ms/);
  assert.match(operatingSystemRule, /--fable-motion-current-duration:\s*120ms/);
  assert.match(animationOffRule, /--fable-motion-current-duration:\s*0ms/);
  assert.match(appSource, /root\.dataset\.reducedMotion\s*=\s*String\(launcherPreferences\.reducedMotion\)/);
  assert.match(appSource, /root\.dataset\.animationIntensity\s*=\s*launcherPreferences\.animationIntensity/);
});

test("motion duration parsing accepts milliseconds and seconds with a fallback", () => {
  assert.equal(parseMotionDurationMs("120ms", 180), 120);
  assert.equal(parseMotionDurationMs("0.18s", 180), 180);
  assert.equal(parseMotionDurationMs("invalid", 180), 180);
  assert.equal(parseMotionDurationMs("-1ms", 180), 180);
});

test("operating system and launcher preferences both disable nonessential motion", () => {
  assert.equal(isMotionReduced({ systemReducedMotion: true, animationIntensity: "full" }), true);
  assert.equal(isMotionReduced({ systemReducedMotion: false, animationIntensity: "reduced" }), true);
  assert.equal(isMotionReduced({ systemReducedMotion: false, animationIntensity: "off" }), true);
  assert.equal(isMotionReduced({ systemReducedMotion: false, animationIntensity: "full" }), false);
});

test("page transitions are skipped when unsupported or reduced motion is enabled", () => {
  assert.equal(shouldUseViewTransition({ supported: false, reducedMotion: false }), false);
  assert.equal(shouldUseViewTransition({ supported: true, reducedMotion: true }), false);
  assert.equal(shouldUseViewTransition({ supported: true, reducedMotion: false }), true);
});

test("route updates run immediately when View Transitions are unsupported or motion is reduced", () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const startedTransitions = [];
  const updates = [];
  const documentStub = {
    documentElement: { dataset: { animationIntensity: "full", reducedMotion: "false" } },
  };
  globalThis.document = documentStub;
  globalThis.window = { matchMedia: () => ({ matches: false }) };

  try {
    transitionView(() => updates.push("unsupported"));
    documentStub.startViewTransition = () => {
      startedTransitions.push(true);
      return { finished: Promise.resolve(), skipTransition() {} };
    };
    documentStub.documentElement.dataset.reducedMotion = "true";
    transitionView(() => updates.push("launcher-reduced"));
    documentStub.documentElement.dataset.reducedMotion = "false";
    documentStub.documentElement.dataset.animationIntensity = "off";
    transitionView(() => updates.push("launcher-off"));
    documentStub.documentElement.dataset.animationIntensity = "full";
    window.matchMedia = () => ({ matches: true });
    transitionView(() => updates.push("reduced"));

    assert.deepEqual(updates, ["unsupported", "launcher-reduced", "launcher-off", "reduced"]);
    assert.deepEqual(startedTransitions, []);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("a new route transition skips the previous snapshot and applies both updates", () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const updates = [];
  const skippedTransitions = [];
  const documentStub = {
    documentElement: { dataset: { animationIntensity: "full" } },
    startViewTransition(update) {
      update();
      const index = skippedTransitions.length;
      return { finished: new Promise(() => {}), skipTransition: () => skippedTransitions.push(index) };
    },
  };
  globalThis.document = documentStub;
  globalThis.window = { matchMedia: () => ({ matches: false }) };

  try {
    transitionView(() => updates.push("first"));
    transitionView(() => updates.push("latest"));

    assert.deepEqual(updates, ["first", "latest"]);
    assert.deepEqual(skippedTransitions, [0]);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("launcher route changes use View Transitions without replacing the main content host", () => {
  assert.match(appSource, /import \{ transitionView \} from "\.\/features\/motion\/viewTransitions\.ts"/);
  assert.match(appSource, /transitionView\(\(\) =>/);
  assert.doesNotMatch(appSource, /setActivePage\("(?:home|instances|browse|servers|skins|downloads)"\)/);
  assert.match(foundationCss, /\.app-shell \.main-content\s*\{[^}]*view-transition-name:\s*fable-main-content/s);
  assert.match(foundationCss, /::view-transition-old\(fable-main-content\)/);
  assert.match(foundationCss, /::view-transition-new\(fable-main-content\)/);
  assert.match(appSource, /onBack=\{\(\) => transitionView\(\(\) => \{\s*setInstanceDetailId\(null\);/);
});

test("route transitions animate main content without fading the persistent shell", () => {
  const rootSnapshotRule = foundationCss.match(/::view-transition-group\(root\),\s*::view-transition-old\(root\),\s*::view-transition-new\(root\)\s*\{([^}]+)\}/s)?.[1] ?? "";

  assert.match(rootSnapshotRule, /animation:\s*none\s*!important/);
  assert.match(foundationCss, /::view-transition-old\(fable-main-content\)[\s\S]*?animation:\s*fable-page-exit/);
  assert.match(foundationCss, /::view-transition-new\(fable-main-content\)[\s\S]*?animation:\s*fable-page-enter/);
});

test("all pages use the shared responsive Home sidebar width", () => {
  const workspaceRule = themeCss.match(/\.app-shell\[data-page\] \.app-workspace\s*\{([^}]+)\}/s)?.[1] ?? "";
  const homeWorkspaceRules = [themeCss, appCss].flatMap((stylesheet) =>
    [...stylesheet.matchAll(/\.app-shell\[data-page="home"\] \.app-workspace[^{}]*\{([^}]+)\}/g)].map(([, rule]) => rule),
  );

  assert.match(themeCss, /\.app-shell\s*\{[^}]*--sidebar-width:\s*88px/s);
  assert.match(workspaceRule, /grid-template-columns:\s*var\(--sidebar-width\)\s+minmax\(0,\s*1fr\)/);
  assert.ok(homeWorkspaceRules.every((rule) => !/grid-template-columns/.test(rule)));
});

test("presence lifecycle cancels stale timers and supports rapid reopen", () => {
  const presence = readFileSync(new URL("../src/features/motion/useMotionPresence.ts", import.meta.url), "utf8");
  assert.match(presence, /window\.clearTimeout\(timeoutId\)/);
  assert.match(presence, /window\.cancelAnimationFrame\(frameId\)/);
  assert.match(presence, /transitionId\.current === currentTransitionId/);
  assert.match(presence, /phase === "exiting"/);
});

test("shared modal and menu primitives keep exit surfaces present but inert", () => {
  for (const source of [modalSource]) {
    assert.match(source, /useMotionPresence/);
    assert.match(source, /data-motion-phase/);
    assert.match(source, /inert=\{presence\.isInert\}/);
  }
  assert.match(popoverSource, /useMotionPresence/);
  assert.match(popoverSource, /data-motion-phase/);
  assert.match(popoverSource, /inert=\{presence\.isInert \|\| !positioned\}/);
  assert.match(dropdownSource, /<AnchoredPopover/);
});

test("custom account, notification, and add-account overlays share the presence lifecycle", () => {
  for (const source of [accountPopoverSource, notificationCenterSource, addAccountSource]) {
    assert.match(source, /useMotionPresence/);
    assert.match(source, /data-motion-phase/);
  }
  assert.match(accountPopoverSource, /inert=\{presence\.isInert\}/);
  assert.match(notificationCenterSource, /inert=\{panelPresence\.isInert\}/);
  assert.match(addAccountSource, /inert=\{presence\.isInert\}/);
});

test("inline popovers, submenus, and expandable groups preserve enter and exit states", () => {
  for (const source of [instanceDialogsSource, instanceActionMenuSource, libraryGroupSource]) {
    assert.match(source, /useMotionPresence/);
    assert.match(source, /data-motion-phase/);
  }
  assert.match(instanceDialogsSource, /open=\{isOpen && gameVersionOpen\}/);
  assert.match(instanceDialogsSource, /onEscape=\{\(\) => \{ setGameVersionOpen\(false\)/);
  assert.match(instanceDialogsSource, /inert=\{moreOptionsPresence\.isInert\}/);
  assert.match(instanceActionMenuSource, /inert=\{groupSubmenuPresence\.isInert\}/);
  assert.match(libraryGroupSource, /inert=\{contentPresence\.isInert\}/);
  assert.match(instanceDialogsSource, /const iconLibraryPresence = useMotionPresence\(isOpen && iconLibraryOpen, "fast"\)/);
  assert.match(instanceDialogsSource, /iconLibraryPresence\.isPresent \? createPortal/);
});

test("skin model editor uses the shared anchored popup foundation", () => {
  assert.match(skinPreviewSource, /<AnchoredPopover/);
  assert.match(skinPreviewSource, /anchorRef=\{modelEditButtonRef\}/);
  assert.match(skinPreviewSource, /className="skin-model-edit-popover"/);
  assert.doesNotMatch(skinPreviewSource, /modelEditPosition|activeModelEditPosition|createPortal/);
});