// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

test("i18n initializes English by default and changes to a normalized explicit locale", async () => {
  const { changeApplicationLocale, initializeI18n, i18n } = await import("../src/i18n/index.ts");

  await initializeI18n("en");
  assert.equal(i18n.language, "en");

  await changeApplicationLocale("pt-BR");
  assert.equal(i18n.language, "pt-BR");
});

test("the document language follows initial and live locale changes", async () => {
  const { changeApplicationLocale, initializeI18n } = await import("../src/i18n/index.ts");
  const previousDocument = globalThis.document;
  globalThis.document = { documentElement: { lang: "" } };

  try {
    await initializeI18n("ru");
    assert.equal(globalThis.document.documentElement.lang, "ru");
    await changeApplicationLocale("de");
    assert.equal(globalThis.document.documentElement.lang, "de");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("structured errors translate by stable code and unknown codes use the plain fallback", async () => {
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  const { translateStructuredError, STRUCTURED_ERROR_FALLBACK } = await import("../src/i18n/structuredErrors.ts");

  await initializeI18n("en");
  i18n.addResource("en", "errors", "INSTALL_FAILED", "Installation failed for {{name}}.");
  assert.equal(
    translateStructuredError({ code: "INSTALL_FAILED", params: { name: "Modpack" } }),
    "Installation failed for Modpack.",
  );
  assert.equal(
    translateStructuredError({ code: "Some English backend error" }),
    STRUCTURED_ERROR_FALLBACK,
  );
  assert.equal(STRUCTURED_ERROR_FALLBACK.includes("Some English backend error"), false);
});

test("locale persistence retains the selected preference when browser storage is unavailable", async () => {
  const { loadLocalePreference, saveLocalePreference } = await import("../src/i18n/localePersistence.ts");
  const previousWindow = globalThis.window;

  try {
    globalThis.window = {
      localStorage: {
        getItem() {
          throw new Error("storage unavailable");
        },
        setItem() {
          throw new Error("storage unavailable");
        },
      },
    };
    assert.equal(saveLocalePreference("de"), "de");
    assert.equal(loadLocalePreference(), "de");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("legacy browser system preference is rewritten to English on load", async () => {
  const persistence = await import(`../src/i18n/localePersistence.ts?migration=${Date.now()}`);
  const previousWindow = globalThis.window;
  let storedPreference = "system";

  try {
    globalThis.window = {
      localStorage: {
        getItem() {
          return storedPreference;
        },
        setItem(_key, value) {
          storedPreference = value;
        },
      },
    };

    assert.equal(persistence.loadLocalePreference(), "en");
    assert.equal(storedPreference, "en");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("the backend locale preference wins over stale browser storage", async () => {
  const { initializeI18n } = await import("../src/i18n/configuration.ts");
  const { loadLocalePreference } = await import("../src/i18n/localePersistence.ts");
  const previousWindow = globalThis.window;

  try {
    globalThis.window = {
      localStorage: {
        getItem() {
          return "system";
        },
        setItem() {
          throw new Error("storage unavailable");
        },
      },
    };

    await initializeI18n("de");
    assert.equal(loadLocalePreference(), "de");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("locale resource bundles do not share mutable catalogue objects", async () => {
  const { localeResources } = await import("../src/i18n/locales.ts");

  localeResources.en.errors.TEST_ONLY = "English";
  assert.equal(localeResources.de.errors.TEST_ONLY, undefined);
  delete localeResources.en.errors.TEST_ONLY;
});
