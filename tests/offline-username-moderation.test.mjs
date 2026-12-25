// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import test from "node:test";
import { createServer } from "vite";
import { isUsableAccount } from "../src/features/accounts/validation.ts";
import {
  OFFLINE_USERNAME_ERROR_CODES,
  getOfflineUsernameErrorMessage,
} from "../src/features/accounts/offlineUsernameModeration.ts";

const rustSource = readFileSync(new URL("../src-tauri/src/offline.rs", import.meta.url), "utf8");
const moderationSource = readFileSync(new URL("../src-tauri/src/moderation.rs", import.meta.url), "utf8");
const frontendValidationSource = readFileSync(new URL("../src/features/accounts/offlineUsernameModeration.ts", import.meta.url), "utf8");
const dialogSource = readFileSync(new URL("../src/components/layout/OfflineProfileDialog.tsx", import.meta.url), "utf8");

test("the frontend delegates username validation to the authoritative Rust command", () => {
  assert.match(frontendValidationSource, /invoke<[^>]+>\("validate_offline_username"/);
  assert.doesNotMatch(frontendValidationSource, /offline-username-blocklist\.json/);
  assert.match(rustSource, /pub async fn validate_offline_username/);
  assert.match(rustSource, /moderation::validate_format/);
  assert.match(rustSource, /moderation::validate_moderation/);
});

test("Rust moderation only blocks terms at username or underscore boundaries", () => {
  assert.match(moderationSource, /pub fn is_inappropriate[\s\S]*?starts_at_username_boundary/);
  assert.match(moderationSource, /restricted_substrings\.iter\(\)\.any/);
  assert.match(moderationSource, /match entry\.match_policy\.as_str\(\)/);
  assert.match(moderationSource, /collapse_repeated_characters/);
});

test("frontend exposes one localized message for each structured backend error code", () => {
  assert.deepEqual(Object.keys(OFFLINE_USERNAME_ERROR_CODES).sort(), [
    "DUPLICATE_USERNAME",
    "EMPTY_USERNAME",
    "INAPPROPRIATE_USERNAME",
    "INVALID_USERNAME_CHARACTERS",
    "PROFILE_LIMIT_REACHED",
    "RESERVED_USERNAME",
    "USERNAME_REQUIRES_ALPHANUMERIC",
    "USERNAME_TOO_LONG",
    "USERNAME_TOO_SHORT",
    "VALIDATION_UNAVAILABLE",
  ].sort());
  for (const code of Object.values(OFFLINE_USERNAME_ERROR_CODES)) {
    assert.equal(typeof getOfflineUsernameErrorMessage(code, (key) => key), "string");
  }
  assert.equal(
    getOfflineUsernameErrorMessage("INAPPROPRIATE_USERNAME", (key) => key),
    "offlineProfile.usernameInappropriate",
  );
  assert.equal(
    getOfflineUsernameErrorMessage("DUPLICATE_USERNAME", (key) => key),
    "offlineProfile.usernameDuplicate",
  );
  assert.equal(
    getOfflineUsernameErrorMessage("unexpected", (key) => key),
    "offlineProfile.usernameValidationUnavailable",
  );
});

test("all supported locales define the offline username helper and validation messages", () => {
  const languages = ["de", "en", "es", "pt-BR", "ru"];
  const keys = [
    "usernameNeutralHelper",
    "usernameEmpty",
    "usernameTooShort",
    "usernameTooLong",
    "usernameInvalidCharacters",
    "usernameRequiresAlphanumeric",
    "usernameInappropriate",
    "usernameReserved",
    "usernameDuplicate",
    "usernameValidationUnavailable",
  ];
  for (const language of languages) {
    const locale = JSON.parse(readFileSync(
      new URL(`../src/i18n/locales/${language}/accounts.json`, import.meta.url),
      "utf8",
    ));
    for (const key of keys) {
      assert.equal(typeof locale.offlineProfile[key], "string", `${language}.${key}`);
    }
  }
});

test("Microsoft profile names are not subject to the offline profanity policy", () => {
  const microsoft = {
    id: "microsoft-account-id",
    accountType: "microsoft",
    displayName: "Player",
    minecraftProfile: {
      id: "0123456789abcdef0123456789abcdef",
      name: "Fuck",
      avatarUrl: null,
    },
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  };
  assert.equal(isUsableAccount(microsoft), true);
});

test("moderation resources include all 15 valid language dictionaries and a manifest", () => {
  const languages = ["en", "hi", "es", "pt", "ru", "de", "fr", "it", "bn", "ur", "ar", "tr", "pl", "nl", "id"];
  const root = new URL("../src-tauri/resources/moderation/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", root), "utf8"));
  const report = JSON.parse(readFileSync(new URL("import-report.json", root), "utf8"));
  assert.equal(manifest.schemaVersion, 1);
  assert.deepEqual(manifest.sources.map(({ name, commit }) => [name, commit]), [
    ["LDNOOBW", "5faf2ba42d7b1c0977169ec3611df25a3c08eb13"],
    ["SURGE_AI", "db99278fc4c2e5238a4285558fb072cc21420e04"],
    ["PROFANITY_CSV", "402f12c87cc4b06cbdd9577824a4a4cb8af6b38b"],
    ["CLEANWORD", "1e98ef6815e7241cd7513356c4da93c34d6aa039"],
    ["INDONESIAN_SUPPLEMENT", "eae672d2647331676973488ca014349837414b56"],
  ]);
  for (const [name, filename] of Object.entries({
    reservedNames: "reserved-names.json",
    exceptions: "exceptions.json",
    normalization: "normalization.json",
  })) {
    const text = readFileSync(new URL(filename, root), "utf8");
    assert.equal(
      createHash("sha256").update(text).digest("hex"),
      manifest.supportResourceHashes[name],
    );
  }
  for (const license of [
    "LDNOOBW-LICENSE.txt",
    "SURGE-AI-LICENSE.txt",
    "PROFANITY-CSV-LICENSE.txt",
    "CLEANWORD-LICENSE.txt",
    "INDONESIAN-LICENSE.txt",
    "ATTRIBUTION.md",
  ]) {
    assert.equal(existsSync(new URL(`licenses/${license}`, root)), true, license);
  }
  const allTerms = new Set();
  let totalLanguageEntries = 0;
  for (const language of languages) {
    const text = readFileSync(new URL(`dictionaries/${language}.json`, root), "utf8");
    const dictionary = JSON.parse(text);
    assert.equal(dictionary.language, language);
    assert.equal(
      createHash("sha256").update(text).digest("hex"),
      manifest.dictionaryHashes[language],
    );
    totalLanguageEntries += dictionary.entries.length;
    for (const entry of dictionary.entries) {
      assert.match(entry.term, /^[A-Za-z0-9_]{3,16}$/);
      assert.ok(["exact", "segment", "restricted_substring", "normalized"].includes(entry.matchPolicy));
      assert.ok(entry.sources.length > 0);
      allTerms.add(entry.term);
    }
  }
  assert.equal(report.totalLanguageEntries, totalLanguageEntries);
  assert.equal(report.globallyDistinctTerms, allTerms.size);
  assert.equal(report.termsSharedAcrossLanguages, totalLanguageEntries - allTerms.size);
  assert.equal(report.perLanguageStats.find(({ language }) => language === "ar").finalUnique, 0);
  for (const source of report.sourceStats) {
    const rejected = source.rejectedInvalidLength
      + source.rejectedSpaces
      + source.rejectedUnsupportedSymbols
      + source.rejectedUnicode
      + source.rejectedControl;
    assert.equal(source.candidateTerms, source.eligible + rejected);
  }
  for (const language of report.perLanguageStats) {
    assert.ok(language.candidateTerms >= language.eligible);
    assert.equal(language.eligible, language.finalUnique + language.duplicatesRemoved);
  }
});

test("offline profile dialog renders one dynamic, accessible username helper", () => {
  assert.match(dialogSource, /aria-describedby="offline-username-helper"/);
  assert.match(dialogSource, /id="offline-username-helper"/);
  assert.match(dialogSource, /role=\{usernameErrorCode \? "alert" : "status"\}/);
  assert.match(dialogSource, /t\("offlineProfile\.usernameNeutralHelper"\)/);
  assert.doesNotMatch(dialogSource, /profileCount|3–16 characters/g);
  assert.doesNotMatch(dialogSource, /offlineProfile\.(modeNote|replacementNote|uuid)/);
});

test("production offline profile dialog renders with localized single-helper markup", async () => {
  const server = await createServer({
    configFile: "vite.config.ts",
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const { OfflineProfileDialog } = await server.ssrLoadModule("/src/components/layout/OfflineProfileDialog.tsx");
    const i18n = createInstance();
    await i18n.use(initReactI18next).init({
      lng: "en",
      fallbackLng: false,
      resources: {
        en: {
          accounts: JSON.parse(readFileSync(new URL("../src/i18n/locales/en/accounts.json", import.meta.url), "utf8")),
          common: JSON.parse(readFileSync(new URL("../src/i18n/locales/en/common.json", import.meta.url), "utf8")),
        },
      },
      interpolation: { escapeValue: false },
    });
    const html = renderToStaticMarkup(
      React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(OfflineProfileDialog, {
          isOpen: true,
          profile: null,
          onClose: () => undefined,
          onSave: async () => ({ id: "fixture", username: "Fixture", uuid: "fixture", accountType: "offline" }),
        }),
      ),
    );
    assert.match(html, /role="dialog"/);
    assert.match(html, /aria-describedby="offline-username-helper"/);
    assert.match(html, /id="offline-username-helper"[^>]*role="status"/);
    assert.match(html, />3–16 characters<\/p>/);
    assert.doesNotMatch(html, /Offline Mode|Offline UUID|replacement|profile count/i);
  } finally {
    await server.close();
  }
});

test("existing offline profiles remain identity-valid without retroactive moderation", () => {
  assert.match(rustSource, /pub\(crate\) fn validate_profile_identity[\s\S]*?validate_username\(&profile\.username\)\?/);
  assert.match(rustSource, /pub fn is_blocked_username/);
  assert.doesNotMatch(dialogSource, /offlineProfile\.replacementNote/);
});
