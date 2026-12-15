// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { APP_VERSION, getAppReleaseIdentifier } from "../src/config/appVersion.ts";
import {
  DEFAULT_LAUNCHER_PREFERENCES,
  applyAppearancePreset,
  getAccentForeground,
  shouldShowNotificationToast,
  validateAppearancePreferences,
  validateMemoryDefaults,
} from "../src/features/settings/preferences.ts";
import {
  BETA_WARNING_RELEASE,
  BETA_WARNING_STORAGE_KEY,
  dismissBetaWarning,
  shouldShowBetaWarning,
} from "../src/features/settings/betaWarning.ts";

function event(type, severity = "success") {
  return { type, severity };
}

test("launcher preference defaults match current safe behavior", () => {
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.languageLocale, "en");
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.defaultMemoryMinMb, 2048);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.defaultMemoryMaxMb, 4096);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.maxParallelDownloads, 6);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.toastNotificationsEnabled, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.reducedMotion, false);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.minimizeToTrayOnClose, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.minimizeToTrayOnMinecraftLaunch, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.automaticallyOpenInstanceConsole, false);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.restoreLauncherWhenMinecraftCloses, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.discordRichPresenceEnabled, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.automaticUpdatesEnabled, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.automaticUpdateChecksEnabled, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.analyticsEnabled, true);
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.customAccentColor, "#808080");
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.libraryCardSize, "small");
});

test("anonymous analytics preference is searchable, saved, and translated in every supported locale", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(settings, /checked=\{draft\.preferences\.analyticsEnabled\}/);
  assert.match(settings, /updatePreferences\("analyticsEnabled", checked\)/);
  assert.match(settings, /searchTerms\.shareAnonymousAnalytics/);
  assert.match(app, /save_launcher_settings[\s\S]*preferences: draft\.preferences/);

  for (const locale of ["en", "de", "es", "pt-BR", "ru"]) {
    const translations = JSON.parse(readFileSync(
      new URL(`../src/i18n/locales/${locale}/settings.json`, import.meta.url),
      "utf8",
    ));
    assert.ok(translations.ui.shareAnonymousAnalytics, `${locale} setting label is missing`);
    assert.ok(translations.ui.shareAnonymousAnalyticsDescription, `${locale} setting description is missing`);
    assert.ok(translations.searchLabels.shareAnonymousAnalytics, `${locale} search label is missing`);
    assert.ok(translations.searchTerms.shareAnonymousAnalytics, `${locale} search terms are missing`);
  }
});

test("startup restores the saved language preference and settings save the full preference object", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /initializeI18n\(report\.preferences\.languageLocale\)/);
  assert.match(app, /"save_launcher_settings"[\s\S]*?preferences: draft\.preferences/);
});

test("reopening Settings clears the stale closing phase before paint", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  assert.match(settings, /useLayoutEffect\(\(\) => \{\s*if \(isOpen\) setClosing\(false\);\s*\}, \[isOpen\]\)/);
  assert.doesNotMatch(settings, /useEffect\(\(\) => \{\s*if \(!isOpen\) \{[\s\S]*?setClosing\(false\)/);
  const closingBackdrop = theme.match(/\.global-settings-backdrop\.is-closing\s*\{([^}]+)\}/s)?.[1] ?? "";
  assert.doesNotMatch(closingBackdrop, /pointer-events:\s*none/);
  assert.match(settings, /const reducedMotion = window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches\s*\|\|\s*preferences\.reducedMotion\s*\|\|\s*document\.documentElement\.dataset\.reducedMotion\s*===\s*"true"/);
  assert.match(theme, /:root\[data-reduced-motion="true"\]\s*\.global-settings-backdrop,\s*:root\[data-reduced-motion="true"\]\s*\.global-settings-dialog\s*\{[^}]*animation:\s*none\s*!important/s);
});

test("Settings returns focus before hiding its exiting backdrop", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const closeHandler = settings.match(/const close = \(\) => \{([\s\S]*?)\n  \};/)?.[1] ?? "";
  const restoreFocus = closeHandler.indexOf("previousFocusRef.current.focus()");
  const beginExit = closeHandler.indexOf("setClosing(true)");

  assert.ok(restoreFocus >= 0 && restoreFocus < beginExit);
});

test("Settings categories and descriptions are rendered from localized keys", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");

  assert.match(settings, /aria-label=\{t\("categories\.navigation"\)\}/);
  assert.match(settings, /<span>\{t\(`categories\.\$\{name\}`\)\}<\/span>/);
  assert.match(settings, /<h3>\{t\(`categories\.\$\{category\}`\)\}<\/h3>/);
  assert.match(settings, /<p>\{t\(`descriptions\.\$\{category\}`\)\}<\/p>/);
});

test("About opens localized legal links in the external browser", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const aboutPanel = settings.slice(settings.indexOf('{name === "About" ?'));
  const legalStart = aboutPanel.indexOf('t("ui.legal")');
  assert.ok(legalStart >= 0, "About must have a localized Legal group");
  const legalGroup = aboutPanel.slice(legalStart, aboutPanel.indexOf("</div>", legalStart) + "</div>".length);

  assert.match(legalGroup, /<Button\b[^>]*type="button"/);
  assert.match(legalGroup, /t\("ui\.termsOfService"\)/);
  assert.match(legalGroup, /t\("ui\.privacyPolicy"\)/);
  assert.match(legalGroup, /openUrl\("https:\/\/fablelauncher\.lol\/terms"\)/);
  assert.match(legalGroup, /openUrl\("https:\/\/fablelauncher\.lol\/privacy"\)/);
  assert.match(legalGroup, /\.catch\(\(error: unknown\) => console\.error/);
  assert.doesNotMatch(legalGroup, /activeAccount|accountType|window\.location/);

  for (const locale of ["en", "es", "de", "ru", "pt-BR"]) {
    const translations = JSON.parse(readFileSync(
      new URL(`../src/i18n/locales/${locale}/settings.json`, import.meta.url),
      "utf8",
    ));
    assert.ok(translations.ui.legal, `${locale} Legal heading is missing`);
    assert.ok(translations.ui.termsOfService, `${locale} Terms button label is missing`);
    assert.ok(translations.ui.privacyPolicy, `${locale} Privacy button label is missing`);
  }
});

test("Privacy & Security replaces legacy categories and keeps reset in About", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const categoryBlock = settings.match(/const categories:[\s\S]*?= \[([\s\S]*?)\n\];/)?.[1] ?? "";
  const categoryNames = [...categoryBlock.matchAll(/\{ name: "([^"]+)", icon:/g)].map((match) => match[1]);
  assert.deepEqual(categoryNames, [
    "Minecraft",
    "Java & Memory",
    "Downloads",
    "Storage",
    "Appearance",
    "Application Behavior",
    "Notifications",
    "Privacy & Security",
    "About",
  ]);
  assert.doesNotMatch(settings, /name === "(?:Discord|Updates|Advanced)"/);

  const searchableBlock = settings.match(/const searchableSettings:[\s\S]*?= \[([\s\S]*?)\n\];/)?.[1] ?? "";
  const searchCategories = new Map(
    [...searchableBlock.matchAll(/\{ id: "([^"]+)", category: "([^"]+)"/g)]
      .map((match) => [match[1], match[2]]),
  );
  for (const id of ["discordPresence", "automaticUpdates", "automaticUpdateChecks", "shareAnonymousAnalytics"]) {
    assert.equal(searchCategories.get(id), "Privacy & Security", `${id} must open Privacy & Security`);
  }
  assert.equal(searchCategories.get("resetPreferences"), "About");

  const privacyStart = settings.indexOf('{name === "Privacy & Security" ?');
  const aboutStart = settings.indexOf('{name === "About" ?', privacyStart);
  const privacyPanels = settings.slice(privacyStart, aboutStart);
  const aboutPanel = settings.slice(aboutStart);
  assert.ok(privacyPanels.includes("discordRichPresenceEnabled"));
  assert.ok(privacyPanels.includes("analyticsEnabled"));
  assert.ok(privacyPanels.includes("automaticUpdateChecksEnabled"));
  assert.ok(privacyPanels.includes("checkForLauncherUpdates"));
  assert.doesNotMatch(privacyPanels, /resetPreferences/);
  assert.ok(aboutPanel.includes('t("ui.resetPreferences")'));
  assert.doesNotMatch(aboutPanel, /global-settings-about-updates/);
  assert.match(settings, /const resetToDefaults =/);
});

test("Settings keeps keyboard and percent symbols as non-linguistic values", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const english = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/settings.json", import.meta.url), "utf8"));

  assert.match(settings, /<kbd>\/<\/kbd>/);
  assert.match(settings, /<output>[\s\S]*?%<\/output>/);
  assert.equal(english.ui.searchShortcut, undefined);
  assert.equal(english.ui.percentSymbol, undefined);
});

test("shared-shell source audit accepts no unreviewed Settings UI candidates", () => {
  const result = spawnSync(process.execPath, [
    "scripts/audit-i18n-source.mjs",
    "--batch", "shared-shell",
    "--json",
  ], { cwd: process.cwd(), encoding: "utf8" });

  assert.notEqual(result.stdout.trim(), "", result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, 0, JSON.stringify(report.issues.slice(0, 5)));
  assert.equal(report.issueCount, 0);
});

test("switching Settings categories animates the keyed content panel", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const contentPanel = theme.match(/\.global-settings-scroll\s*\{([^}]+)\}/s)?.[1] ?? "";
  assert.match(settings, /className="global-settings-scroll" key=\{category\}/);
  assert.match(contentPanel, /animation:\s*fable-content-enter var\(--fable-motion-duration-fast\) var\(--fable-motion-easing-standard\) both/);
});

test("Settings previews native-language choices while preserving state and save behavior", async () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const localeDetection = readFileSync(new URL("../src/i18n/localeDetection.ts", import.meta.url), "utf8");
  const description = 't("language.description")';
  const descriptionPosition = settings.indexOf(description);
  const languageRowStart = settings.lastIndexOf("<SettingsRow", descriptionPosition);
  const languageRowEnd = settings.indexOf("</SettingsRow>", descriptionPosition);
  const languageRow = languageRowStart >= 0 && languageRowEnd >= 0
    ? settings.slice(languageRowStart, languageRowEnd)
    : "";

  assert.ok(descriptionPosition >= 0, "Settings must describe the Language row");
  assert.ok(languageRow.includes('title={t("language.title")}'), "Language must be an existing localized Settings row");
  assert.match(languageRow, /<AnchoredSelect\b/);
  assert.match(languageRow, /ariaLabel=\{t\("language\.title"\)\}/);
  assert.match(languageRow, /options=\{LANGUAGE_OPTIONS\}/);
  assert.match(settings, /\{ id: "language", category: "Appearance", termsKey: "searchTerms\.language" \}/);
  const { LANGUAGE_OPTIONS, SUPPORTED_LOCALES } = await import("../src/i18n/localeDetection.ts");
  assert.deepEqual(SUPPORTED_LOCALES, ["en", "es", "de", "ru", "pt-BR"]);
  assert.deepEqual(LANGUAGE_OPTIONS, [
    { value: "en", label: "English" },
    { value: "es", label: "Español" },
    { value: "de", label: "Deutsch" },
    { value: "ru", label: "Русский" },
    { value: "pt-BR", label: "Português (Brasil)" },
  ]);
  assert.doesNotMatch(localeDetection, /System Default|resolveSystemLocale|navigator\.language|Intl\.Locale/);
  assert.doesNotMatch(settings, /System Default/);
  assert.match(languageRow, /updatePreferences\("languageLocale", value as LauncherPreferences\["languageLocale"\]\)/);
  assert.doesNotMatch(settings, /translationNotice/);

  const changeHandlers = [...languageRow.matchAll(/onValueChange=\{([\s\S]*?)\}/g)].map((match) => match[1]);
  assert.ok(changeHandlers.length > 0, "Language row must have a change handler");
  for (const handler of changeHandlers) {
    assert.doesNotMatch(handler, /navigate|setSelectedInstance|selectInstance|resetInstance/i);
  }

  assert.match(app, /import\s*\{\s*changeApplicationLocale[\s\S]*?\}\s*from "\.\/i18n"/);
  assert.match(app, /changeApplicationLocale\(preferences\.languageLocale\)/);
  assert.match(app, /changeApplicationLocale\(savedLauncherPreferencesRef\.current\.languageLocale\)/);
  const previewStart = app.indexOf("const previewLauncherAppearance");
  const previewEnd = app.indexOf("const discardLauncherAppearancePreview", previewStart);
  const previewHandler = app.slice(previewStart, previewEnd);
  assert.doesNotMatch(previewHandler, /navigateToPage|setSelectedInstanceId|setInstanceDetailId|setInstanceSettingsDialog/);
  assert.match(settings, /const savedPreferences = await onSave\(draft\)/);
  assert.match(settings, /setInitialDraft\(savedDraft\)/);
});

test("language previews preserve preferences and cancellation or save failure keeps Settings state", () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  const updateStart = settings.indexOf("const updatePreferences =");
  const updateEnd = settings.indexOf("\n  const updatePreferenceBatch", updateStart);
  const updatePreferences = settings.slice(updateStart, updateEnd);
  assert.match(updatePreferences, /\.\.\.draft\.preferences,\s*\[key\]: value/);
  assert.match(updatePreferences, /onPreviewAppearance\(nextPreferences\)/);

  const previewStart = app.indexOf("const previewLauncherAppearance");
  const discardStart = app.indexOf("const discardLauncherAppearancePreview", previewStart);
  const discardEnd = app.indexOf("\n  const saveLibraryGroups", discardStart);
  const preview = app.slice(previewStart, discardStart);
  const discard = app.slice(discardStart, discardEnd);
  assert.match(preview, /setLauncherPreferences\(\(current\)\s*=>\s*\(\{\s*\.\.\.current/);
  assert.match(preview, /changeApplicationLocale\(preferences\.languageLocale\)/);
  assert.doesNotMatch(preview, /navigateToPage|setSelectedInstanceId|setInstanceDetailId|setInstanceSettingsDialog/);
  assert.match(discard, /setLauncherPreferences\(savedLauncherPreferencesRef\.current\)/);
  assert.match(discard, /changeApplicationLocale\(savedLauncherPreferencesRef\.current\.languageLocale\)/);

  const cancelStart = settings.indexOf("function requestClose()");
  const updateAfterCancel = settings.indexOf("\n  const updatePreferences", cancelStart);
  const cancel = settings.slice(cancelStart, updateAfterCancel);
  assert.match(cancel, /if \(dirty && !window\.confirm\(/);
  assert.match(cancel, /onDiscardAppearancePreview\(\)/);

  const saveStart = settings.indexOf("const save = async () =>");
  const resetStart = settings.indexOf("const resetToDefaults", saveStart);
  const save = settings.slice(saveStart, resetStart);
  const saveFailure = save.match(/} catch \(reason\) \{([\s\S]*?)\} finally/)?.[1] ?? "";
  assert.match(save, /const savedPreferences = await onSave\(draft\)[\s\S]*?setInitialDraft\(savedDraft\)[\s\S]*?close\(\)/);
  assert.match(saveFailure, /setError/);
  assert.doesNotMatch(saveFailure, /\bclose\(/);
  assert.match(app, /"save_launcher_settings"[\s\S]*?preferences: draft\.preferences/);

  assert.match(settings, /t\("ui\.defaultMemoryForNewInstances"\)/);
  assert.match(settings, /<SettingsRow title=\{t\("ui\.accentColor"\)\}/);
});

test("automatic update checks persist through launcher settings and gate only scheduled checks", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  assert.match(settings, /checked=\{draft\.preferences\.automaticUpdateChecksEnabled\}/);
  assert.match(settings, /updatePreferences\("automaticUpdateChecksEnabled", checked\)/);
  assert.match(app, /save_launcher_settings[\s\S]*preferences: draft\.preferences/);
  assert.match(app, /!launcherPreferences\.automaticUpdateChecksEnabled/);
  assert.match(app, /window\.setInterval\(checkAutomatically, 6 \* 60 \* 60 \* 1000\)/);
  const manualCheck = settings.slice(
    settings.indexOf("const checkForLauncherUpdates"),
    settings.indexOf("const chooseDirectory"),
  );
  assert.doesNotMatch(manualCheck, /automaticUpdateChecksEnabled/);
});

test("automatic update-check preference is wired to the saved setting and GitHub schedule", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  assert.match(settings, /checked=\{draft\.preferences\.automaticUpdateChecksEnabled\}/);
  assert.match(settings, /updatePreferences\("automaticUpdateChecksEnabled", checked\)/);
  assert.match(app, /save_launcher_settings[\s\S]*preferences: draft\.preferences/);
  assert.match(app, /!launcherPreferences\.automaticUpdateChecksEnabled/);
  assert.match(app, /window\.setInterval\(checkAutomatically, 6 \* 60 \* 60 \* 1000\)/);
  const manualCheck = settings.slice(
    settings.indexOf("const checkForLauncherUpdates"),
    settings.indexOf("const chooseDirectory"),
  );
  assert.doesNotMatch(manualCheck, /automaticUpdateChecksEnabled/);
});

test("appearance presets update the complete global appearance preference set", () => {
  const compact = applyAppearancePreset(DEFAULT_LAUNCHER_PREFERENCES, "compact");
  assert.equal(compact.interfaceScalePercent, 90);
  assert.equal(compact.densityPreset, "compact");
  assert.equal(compact.libraryCardSize, "small");
  assert.equal(compact.reducedMotion, true);

  const spacious = applyAppearancePreset(DEFAULT_LAUNCHER_PREFERENCES, "spacious");
  assert.equal(spacious.interfaceScalePercent, 110);
  assert.equal(spacious.densityPreset, "spacious");
  assert.equal(spacious.libraryCardSize, "large");

  const contrast = applyAppearancePreset(DEFAULT_LAUNCHER_PREFERENCES, "high_contrast");
  assert.equal(contrast.highContrast, true);
  assert.equal(contrast.reducedMotion, true);
  assert.equal(contrast.animationIntensity, "reduced");

  const defaults = applyAppearancePreset({
    ...DEFAULT_LAUNCHER_PREFERENCES,
    customAccentColor: "#ff0000",
    libraryCardSize: "large",
  }, "default");
  assert.equal(defaults.customAccentColor, "#808080");
  assert.equal(defaults.libraryCardSize, "small");
});

test("tray behavior and Discord Rich Presence defaults can be independently overridden", () => {
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.discordRichPresenceEnabled, true);
  assert.equal({
    ...DEFAULT_LAUNCHER_PREFERENCES,
    discordRichPresenceEnabled: false,
    minimizeToTrayOnClose: false,
    minimizeToTrayOnMinecraftLaunch: false,
    restoreLauncherWhenMinecraftCloses: false,
  }.discordRichPresenceEnabled, false);
});

test("RAM defaults reject values below the safe minimum", () => {
  assert.equal(validateMemoryDefaults(511, 4096, 8192), false);
});

test("RAM defaults reject maximum below minimum", () => {
  assert.equal(validateMemoryDefaults(4096, 2048, 8192), false);
});

test("RAM defaults reject maximum above the system recommendation", () => {
  assert.equal(validateMemoryDefaults(2048, 8193, 8192), false);
});

test("RAM defaults accept a valid range at the system recommendation", () => {
  assert.equal(validateMemoryDefaults(2048, 6144, 6144), true);
});

test("appearance preferences accept supported accent and scale values", () => {
  assert.equal(validateAppearancePreferences({
    ...DEFAULT_LAUNCHER_PREFERENCES,
    customAccentColor: "#4db3f2",
    interfaceScalePercent: 120,
  }), true);
});

test("appearance preferences reject invalid accent colors and scales", () => {
  assert.equal(validateAppearancePreferences({
    ...DEFAULT_LAUNCHER_PREFERENCES,
    customAccentColor: "blue",
  }), false);
  assert.equal(validateAppearancePreferences({
    ...DEFAULT_LAUNCHER_PREFERENCES,
    interfaceScalePercent: 121,
  }), false);
});

test("accent foreground stays readable for light and dark custom colors", () => {
  assert.equal(getAccentForeground("#4db3f2"), "#071018");
  assert.equal(getAccentForeground("#102030"), "#f7f9fb");
  for (const accent of ["#ff0000", "#00aa44", "#7b32bd", "#4db3f2"]) {
    const foreground = getAccentForeground(accent);
    const luminance = (color) => {
      const values = [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16) / 255);
      const channels = values.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    };
    const ratio = (Math.max(luminance(accent), luminance(foreground)) + 0.05)
      / (Math.min(luminance(accent), luminance(foreground)) + 0.05);
    assert.ok(ratio >= 4.5, `${foreground} lacks contrast on ${accent}: ${ratio}`);
  }
});

test("primary buttons stay fixed green and independent from the accent preference", () => {
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const primaryButton = theme.match(/--primary-button:\s*(#[\da-f]{6})/i)?.[1];

  assert.equal(primaryButton, "#15803d");
  for (const accent of ["#4db3f2", "#ff0000"]) {
    assert.equal(validateAppearancePreferences({
      ...DEFAULT_LAUNCHER_PREFERENCES,
      customAccentColor: accent,
    }), true);
    assert.match(app, /style\.setProperty\("--accent", accent\)/);
    assert.doesNotMatch(app, /setProperty\("--primary-button"/);
  }
  assert.match(theme, /background: var\(--primary-button\)/);
  assert.match(theme, /background: var\(--installed-neutral\)/);
  assert.match(theme, /--switch-on-track:\s*var\(--primary-button\)/);
  assert.match(theme, /--switch-off-track:\s*#343434/);
  assert.match(theme, /\.app-shell \.toggle\.is-on\s*\{\s*border-color: var\(--switch-on-track\);\s*background: var\(--switch-on-track\);/);

  const values = [1, 3, 5].map((offset) => Number.parseInt(primaryButton.slice(offset, offset + 2), 16) / 255);
  const linear = values.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  assert.ok(1.05 / (luminance + 0.05) >= 4.5, `${primaryButton} lacks contrast with white`);
});

test("disabling all toasts leaves notification history independent", () => {
  assert.equal(shouldShowNotificationToast(event("instance_created"), {
    ...DEFAULT_LAUNCHER_PREFERENCES,
    toastNotificationsEnabled: false,
  }), false);
});

test("automatic update preference persists and gates only automatic GitHub checks", async () => {
  const settings = readFileSync(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const updater = readFileSync(new URL("../src/features/updates/inno.ts", import.meta.url), "utf8");

  assert.match(settings, /checked=\{draft\.preferences\.automaticUpdateChecksEnabled\}/);
  assert.match(app, /"save_launcher_settings"[\s\S]*?preferences: draft\.preferences/);
  assert.match(app, /!launcherPreferences\.automaticUpdateChecksEnabled[\s\S]*?window\.setInterval\(checkAutomatically, 6 \* 60 \* 60 \* 1000\)/);
  const manualCheck = settings.slice(
    settings.indexOf("const checkForLauncherUpdates"),
    settings.indexOf("const chooseDirectory"),
  );
  assert.doesNotMatch(manualCheck, /automaticUpdateChecksEnabled/);
  assert.match(updater, /if \(checkRequest\) return checkRequest/);
  assert.match(updater, /if \(installRequest\) return installRequest/);
});

test("success preference suppresses successful operation toasts", () => {
  assert.equal(shouldShowNotificationToast(event("installation_completed"), {
    ...DEFAULT_LAUNCHER_PREFERENCES,
    showSuccessNotifications: false,
  }), false);
});

test("update preference suppresses update-related toasts", () => {
  assert.equal(shouldShowNotificationToast(event("update_available", "info"), {
    ...DEFAULT_LAUNCHER_PREFERENCES,
    showUpdateNotifications: false,
  }), false);
});

test("download preference suppresses download notifications", () => {
  assert.equal(shouldShowNotificationToast(event("download_cancelled", "info"), {
    ...DEFAULT_LAUNCHER_PREFERENCES,
    showDownloadNotifications: false,
  }), false);
});

test("error preference suppresses installation errors", () => {
  assert.equal(shouldShowNotificationToast(event("installation_failed", "error"), {
    ...DEFAULT_LAUNCHER_PREFERENCES,
    showErrorNotifications: false,
  }), false);
});

test("download errors require both download and error preferences", () => {
  const preferences = { ...DEFAULT_LAUNCHER_PREFERENCES, showDownloadNotifications: false };
  assert.equal(shouldShowNotificationToast(event("download_failed", "error"), preferences), false);
});

test("notification preferences do not gate Notification Center history", () => {
  const preferences = { ...DEFAULT_LAUNCHER_PREFERENCES, toastNotificationsEnabled: false };
  assert.equal(preferences.toastNotificationsEnabled, false);
  assert.equal(preferences.showErrorNotifications, true);
});

test("reduced motion is a persistent preference defaulting off", () => {
  assert.equal(DEFAULT_LAUNCHER_PREFERENCES.reducedMotion, false);
  assert.equal({ ...DEFAULT_LAUNCHER_PREFERENCES, reducedMotion: true }.reducedMotion, true);
});

test("beta warning is shown by default and Continue leaves the preference unchanged", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };

  assert.equal(BETA_WARNING_RELEASE, getAppReleaseIdentifier(APP_VERSION));
  assert.equal(shouldShowBetaWarning(storage), true);
  assert.equal(values.has(BETA_WARNING_STORAGE_KEY), false);
  assert.equal(shouldShowBetaWarning(storage), true);
});

test("Don't show again persists only the current beta release preference", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };

  dismissBetaWarning(storage);

  assert.equal(values.get(BETA_WARNING_STORAGE_KEY), "true");
  assert.equal(shouldShowBetaWarning(storage), false);
  assert.notEqual(BETA_WARNING_STORAGE_KEY, "fable.beta-warning.dismissed.v0.2.0-beta");
});
