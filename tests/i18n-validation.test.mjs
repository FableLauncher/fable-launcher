// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parseCsv } from "../scripts/i18n-csv.mjs";

async function issueCodes(input) {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  return validateLocaleCatalogue(input).issues.map((issue) => issue.code);
}

const validInput = {
  locale: "es",
  namespace: "common",
  englishJson: JSON.stringify({ greeting: "Hello {{name}}", count_one: "{{count}} item", count_other: "{{count}} items" }),
  translatedJson: JSON.stringify({
    greeting: "Hola {{name}}",
    count_one: "{{count}} elemento",
    count_many: "{{count}} elementos",
    count_other: "{{count}} elementos",
  }),
};

test("validator accepts structurally valid translations with matching variables and plural forms", async () => {
  assert.deepEqual(await issueCodes(validInput), []);
});

test("validator reports missing, extra, and duplicate translation keys", async () => {
  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: JSON.stringify({
      count_one: "{{count}} elemento",
      count_many: "{{count}} elementos",
      count_other: "{{count}} elementos",
    }),
  })).includes("missing_key"));

  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: JSON.stringify({
      greeting: "Hola {{name}}",
      count_one: "{{count}} elemento",
      count_many: "{{count}} elementos",
      count_other: "{{count}} elementos",
      unexpected: "Extra",
    }),
  })).includes("extra_key"));

  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: '{"greeting":"Hola {{name}}","greeting":"Buenas","count_one":"{{count}} uno","count_many":"{{count}} muchos","count_other":"{{count}} varios"}',
  })).includes("duplicate_key"));
});

test("validator rejects empty and English-placeholder translation values", async () => {
  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: JSON.stringify({
      greeting: "",
      count_one: "{{count}} elemento",
      count_many: "{{count}} elementos",
      count_other: "{{count}} elementos",
    }),
  })).includes("empty_value"));

  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: JSON.stringify({
      greeting: "Hello {{name}}",
      count_one: "{{count}} item",
      count_many: "{{count}} items",
      count_other: "{{count}} items",
    }),
  })).includes("placeholder_value"));
});

test("validator accepts punctuation-only interpolation templates as non-linguistic", async () => {
  const json = JSON.stringify({ greetingPrefix: "{{greeting}}, " });
  assert.deepEqual(await issueCodes({
    locale: "es",
    namespace: "common",
    englishJson: json,
    translatedJson: json,
  }), []);
});

test("validator accepts intentionally native language names unchanged", async () => {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  const catalogue = JSON.stringify({ languageNames: { en: "English", es: "Español" } });
  const result = validateLocaleCatalogue({
    locale: "es",
    namespace: "common",
    englishJson: catalogue,
    translatedJson: catalogue,
  });

  assert.deepEqual(result.issues, []);
  assert.equal(result.translatedCount, 2);
});

test("validator accepts approved game branding unchanged", async () => {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  const catalogue = JSON.stringify({ categories: { Minecraft: "Minecraft" } });
  const result = validateLocaleCatalogue({
    locale: "de",
    namespace: "settings",
    englishJson: catalogue,
    translatedJson: catalogue,
  });

  assert.deepEqual(result.issues, []);
  assert.equal(result.translatedCount, 1);
});

test("validator accepts reviewed third-party product names unchanged in Downloads", async () => {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  const catalogue = JSON.stringify({ kinds: { fabricApi: "Fabric API" } });
  const result = validateLocaleCatalogue({
    locale: "es",
    namespace: "downloads",
    englishJson: catalogue,
    translatedJson: catalogue,
  });

  assert.deepEqual(result.issues, []);
  assert.equal(result.translatedCount, 1);
});

test("validator treats empty English source text as a structural error", async () => {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  const emptySource = JSON.stringify({ greeting: "", count_one: "One item", count_other: "{{count}} items" });
  const result = validateLocaleCatalogue({
    locale: "en",
    namespace: "common",
    englishJson: emptySource,
    translatedJson: emptySource,
  });

  assert.ok(result.issues.some((issue) => issue.code === "empty_value"));
  assert.ok(result.invalidCount > 0);
});

test("validator detects interpolation mismatch and malformed JSON", async () => {
  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: JSON.stringify({
      greeting: "Hola {{user}}",
      count_one: "{{count}} elemento",
      count_many: "{{count}} elementos",
      count_other: "{{count}} elementos",
    }),
  })).includes("interpolation_mismatch"));

  assert.ok((await issueCodes({ ...validInput, translatedJson: '{"greeting":' })).includes("malformed_json"));
  assert.ok((await issueCodes({ ...validInput, englishJson: '{"greeting":' })).includes("malformed_json"));
});

test("validator rejects unsupported locale identifiers and plural or namespace parity errors", async () => {
  assert.ok((await issueCodes({ ...validInput, locale: "fr-FR" })).includes("invalid_locale"));
  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: JSON.stringify({ greeting: "Hola {{name}}", count_one: "{{count}} elemento" }),
  })).includes("plural_mismatch"));
  assert.ok((await issueCodes({
    ...validInput,
    englishJson: JSON.stringify({ item_one: "{{count}} item" }),
    translatedJson: JSON.stringify({ item_one: "{{count}} elemento" }),
  })).includes("plural_mismatch"));
  assert.ok((await issueCodes({
    ...validInput,
    namespace: "unknown",
  })).includes("invalid_namespace"));
});

test("validator reports malformed locale identifiers without throwing while checking plurals", async () => {
  const issues = await issueCodes({ ...validInput, locale: "en_US" });
  assert.ok(issues.includes("invalid_locale"));
});

test("validator requires the plural categories supported by each translated locale", async () => {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  const categoriesByLocale = {
    en: ["one", "other"],
    es: ["one", "many", "other"],
    de: ["one", "other"],
    ru: ["one", "few", "many", "other"],
    "pt-BR": ["one", "many", "other"],
  };
  const englishJson = JSON.stringify({ item_one: "{{count}} item", item_other: "{{count}} items" });

  for (const [locale, categories] of Object.entries(categoriesByLocale)) {
    const translatedJson = JSON.stringify(Object.fromEntries(
      categories.map((category) => [`item_${category}`, `Translated ${category} {{count}}`]),
    ));
    const result = validateLocaleCatalogue({
      locale,
      namespace: "common",
      englishJson,
      translatedJson,
    });

    assert.ok(
      !result.issues.some((issue) => issue.code === "plural_mismatch"),
      `${locale} should accept its required plural categories`,
    );
  }

  const incompleteRussian = validateLocaleCatalogue({
    locale: "ru",
    namespace: "common",
    englishJson,
    translatedJson: JSON.stringify({
      item_one: "{{count}} предмет",
      item_other: "{{count}} предметов",
    }),
  });
  assert.ok(incompleteRussian.issues.some((issue) => issue.code === "plural_mismatch"));

  const russianForms = {
    item_one: "{{count}} предмет",
    item_few: "{{count}} предмета",
    item_many: "{{count}} предметов",
    item_other: "{{count}} предмета",
  };
  const validateRussianForms = (forms) => validateLocaleCatalogue({
    locale: "ru",
    namespace: "common",
    englishJson,
    translatedJson: JSON.stringify(forms),
  });
  assert.ok(validateRussianForms({ ...russianForms, item_many: "Много предметов" })
    .issues.some((issue) => issue.code === "interpolation_mismatch"));
  assert.ok(validateRussianForms({ ...russianForms, item_many: "" })
    .issues.some((issue) => issue.code === "empty_value"));
  assert.ok(validateRussianForms({ ...russianForms, item_many: "{{count}} items" })
    .issues.some((issue) => issue.code === "placeholder_value"));
});

test("validator reports namespaces missing from a locale catalogue", async () => {
  const { validateNamespaceParity } = await import("../src/i18n/validation.ts");

  const result = validateNamespaceParity({
    expectedLocales: ["en", "es"],
    expectedNamespaces: ["common", "settings"],
    localeNamespaces: {
      en: ["common", "settings"],
      es: ["common"],
    },
  });

  assert.deepEqual(result.issues.map((issue) => issue.code), ["namespace_parity"]);
  assert.equal(result.issues[0].locale, "es");
  assert.equal(result.issues[0].namespace, "settings");
});

test("validator detects duplicate nested JSON keys before parsing loses them", async () => {
  assert.ok((await issueCodes({
    ...validInput,
    translatedJson: '{"greeting":"Hola {{name}}","count_one":"Uno","count_other":"Varios","nested":{"label":"A","label":"B"}}',
  })).includes("duplicate_key"));
});

test("validator counts each distinct structural issue once", async () => {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  const result = validateLocaleCatalogue({
    ...validInput,
    translatedJson: '{"greeting":"Hola {{name}}","greeting":"Buenas {{name}}","greeting":"Saludos {{name}}","count_one":"{{count}} uno","count_many":"{{count}} muchos","count_other":"{{count}} varios"}',
  });

  assert.equal(result.issues.filter((issue) => issue.code === "duplicate_key").length, 1);
  assert.equal(result.invalidCount, 1);
});

test("validator scopes required keys without treating other batches as missing", async () => {
  const { validateLocaleCatalogue } = await import("../src/i18n/validation.ts");
  const result = validateLocaleCatalogue({
    ...validInput,
    translatedJson: JSON.stringify({ greeting: "Hola {{name}}" }),
    requiredKeys: ["greeting"],
  });

  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.englishKeys, ["greeting"]);
  assert.equal(result.translatedCount, 1);

  const missingRequiredKey = validateLocaleCatalogue({
    ...validInput,
    requiredKeys: ["missing"],
  });
  assert.ok(missingRequiredKey.issues.some((issue) => issue.code === "missing_key" && issue.key === "missing"));
});

test("preparation CLI reports complete seed catalogues and completed source coverage", () => {
  const pathResult = spawnSync(process.execPath, ["scripts/validate-i18n.mjs"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(pathResult.status, 0, pathResult.stderr);
  assert.match(pathResult.stdout, /Report written to .*\.copilot[\\/]plans[\\/]reports[\\/]phase-1-translation-report\.md/);
  assert.equal(existsSync(".copilot/plans/reports/phase-1-translation-report.md"), true);

  const result = spawnSync(process.execPath, ["scripts/validate-i18n.mjs", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, "preparation");
  assert.equal(report.strictPassed, true);
  assert.ok(report.englishTotal > 0);
  assert.equal(report.locales.es.untranslatedCount, 0);
  assert.equal(report.locales.es.completionPercent, 100);
  assert.ok(report.locales.es.namespaces, "report should include per-namespace coverage");
  assert.ok(report.locales.es.namespaces.common.requiredCount > 0);
  assert.equal(
    report.locales.es.namespaces.common.translatedCount,
    report.locales.es.namespaces.common.requiredCount,
  );
  assert.equal(report.locales.es.namespaces.common.missingCount, 0);
  assert.ok(report.locales.es.namespaces.settings.requiredCount > 0);
  assert.equal(
    report.locales.es.namespaces.settings.translatedCount,
    report.locales.es.namespaces.settings.requiredCount,
  );
  assert.ok(report.sourceAudit, "report should include source-coverage results");
  assert.ok(report.sourceAudit.candidateCount > 0);
  assert.equal(report.sourceAudit.issueCount, 0);
  assert.ok(report.rustBoundaryAudit, "report should include Rust boundary coverage");
  assert.ok(report.rustBoundaryAudit.candidateCount > 0);
  assert.equal(report.rustBoundaryAudit.issueCount, 0);

  const strictResult = spawnSync(process.execPath, ["scripts/validate-i18n.mjs", "--strict"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(strictResult.status, 0, strictResult.stderr);
  assert.match(strictResult.stdout, /i18n strict validation passed/);
  assert.match(strictResult.stdout, /source coverage issues: 0/);
});

test("strict validator passes a completed feature batch and global coverage", () => {
  const result = spawnSync(process.execPath, ["scripts/validate-i18n.mjs", "--strict", "--batch", "shared-shell", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const globalAuditResult = spawnSync(process.execPath, ["scripts/audit-i18n-source.mjs", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(globalAuditResult.status, 0, globalAuditResult.stderr);
  const globalAudit = JSON.parse(globalAuditResult.stdout);

  assert.equal(report.batch, "shared-shell");
  assert.equal(report.sourceAudit.batch, "shared-shell");
  assert.ok(report.sourceAudit.candidateCount < globalAudit.candidateCount);
  assert.equal(report.sourceAudit.issueCount, 0);
  assert.equal(report.strictPassed, true);
});

test("Settings inventory assigns every catalogue key to a localization batch", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/settings.json", import.meta.url), "utf8"));
  const inventoryRows = parseCsv(readFileSync(new URL("../scripts/data/phase-1-string-inventory.csv", import.meta.url), "utf8"));
  const inventoriedKeys = new Set(inventoryRows
    .filter((row) => row.namespace === "settings" && ["shared-shell", "java-manager"].includes(row.feature_batch))
    .map((row) => row.key));
  const catalogueKeys = [];

  const visit = (value, prefix = "") => {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (typeof child === "string") catalogueKeys.push(`settings.${path}`);
      else visit(child, path);
    }
  };
  visit(catalogue);

  assert.deepEqual(catalogueKeys.filter((key) => !inventoriedKeys.has(key)), []);
});

test("shared-shell inventory covers every App and Home translation key", () => {
  const inventoryRows = parseCsv(readFileSync(new URL("../scripts/data/phase-1-string-inventory.csv", import.meta.url), "utf8"));
  const inventoriedKeys = new Set(inventoryRows
    .filter((row) => row.feature_batch === "shared-shell" && ["common", "navigation"].includes(row.namespace))
    .map((row) => row.key));
  const sourceKeys = [];
  const collect = (value, prefix) => {
    for (const [key, child] of Object.entries(value)) {
      const path = `${prefix}.${key}`;
      if (typeof child === "string") sourceKeys.push(path);
      else collect(child, path);
    }
  };
  const common = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/common.json", import.meta.url), "utf8"));
  const navigation = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/navigation.json", import.meta.url), "utf8"));
  collect(common.toast, "common.toast");
  collect(common.appMessages, "common.appMessages");
  collect(navigation.pageTitles, "navigation.pageTitles");
  collect(navigation.home, "navigation.home");

  assert.deepEqual(sourceKeys.filter((key) => !inventoriedKeys.has(key)), []);
});

test("instance-library inventory covers every library catalogue key", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/instances.json", import.meta.url), "utf8"));
  const inventoryRows = parseCsv(readFileSync(new URL("../scripts/data/phase-1-string-inventory.csv", import.meta.url), "utf8"));
  const inventoriedKeys = new Set(inventoryRows
    .filter((row) => row.namespace === "instances" && row.feature_batch === "instance-library")
    .map((row) => row.key));
  const catalogueKeys = [];
  const visit = (value, prefix = "") => {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (typeof child === "string") catalogueKeys.push(`instances.${path}`);
      else visit(child, path);
    }
  };
  visit(catalogue.library, "library");
  catalogueKeys.push("instances.browser.loading");

  assert.deepEqual(catalogueKeys.filter((key) => !inventoriedKeys.has(key)), []);
});

test("instance-import inventory covers every import catalogue key", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/instances.json", import.meta.url), "utf8"));
  const inventoryRows = parseCsv(readFileSync(new URL("../scripts/data/phase-1-string-inventory.csv", import.meta.url), "utf8"));
  const inventoriedKeys = new Set(inventoryRows
    .filter((row) => row.namespace === "instances" && row.feature_batch === "instance-import")
    .map((row) => row.key));
  const catalogueKeys = [];
  const visit = (value, prefix = "") => {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (child && typeof child === "object" && !Array.isArray(child)) visit(child, path);
      else catalogueKeys.push(`instances.${path}`);
    }
  };
  visit(catalogue.import, "import");

  assert.deepEqual(catalogueKeys.filter((key) => !inventoriedKeys.has(key)), []);
});

test("notification inventory covers every notification catalogue key", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/notifications.json", import.meta.url), "utf8"));
  const inventoryRows = parseCsv(readFileSync(new URL("../scripts/data/phase-1-string-inventory.csv", import.meta.url), "utf8"));
  const inventoriedKeys = new Set(inventoryRows
    .filter((row) =>
      row.namespace === "notifications"
      && row.feature_batch === "notifications"
      && row.key.startsWith("notifications."),
    )
    .map((row) => row.key));
  const catalogueKeys = [];
  const visit = (value, prefix = "") => {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (typeof child === "string") catalogueKeys.push(`notifications.${path}`);
      else visit(child, path);
    }
  };
  visit(catalogue);

  assert.ok(catalogueKeys.length > 0);
  assert.deepEqual(catalogueKeys.filter((key) => !inventoriedKeys.has(key)), []);
  assert.equal(inventoriedKeys.size, catalogueKeys.length);
});

test("Java manager inventory covers every Java manager catalogue key", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/settings.json", import.meta.url), "utf8"));
  const inventoryRows = parseCsv(readFileSync(new URL("../scripts/data/phase-1-string-inventory.csv", import.meta.url), "utf8"));
  const inventoriedKeys = new Set(inventoryRows
    .filter((row) => row.namespace === "settings" && row.feature_batch === "java-manager")
    .map((row) => row.key));
  const catalogueKeys = [];
  const visit = (value, prefix = "") => {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (typeof child === "string") catalogueKeys.push(`settings.${path}`);
      else visit(child, path);
    }
  };
  if (catalogue.javaManager) visit(catalogue.javaManager, "javaManager");

  assert.ok(catalogue.javaManager);
  assert.ok(catalogueKeys.length > 0);
  assert.deepEqual(catalogueKeys.filter((key) => !inventoriedKeys.has(key)), []);
  assert.equal(inventoriedKeys.size, catalogueKeys.length);
});

test("Java manager renders localized operation statuses instead of backend prose", () => {
  const source = readFileSync(new URL("../src/components/settings/JavaManager.tsx", import.meta.url), "utf8");

  assert.match(source, /useTranslation/);
  assert.match(source, /javaManager\.errors\.install/);
  assert.match(source, /console\.error/);
  assert.doesNotMatch(source, /progress\.phase/);
  assert.doesNotMatch(source, /setError\(typeof installError === "string" \? installError/);
});

test("downloads inventory covers every Downloads catalogue key", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../src/i18n/locales/en/downloads.json", import.meta.url), "utf8"));
  const inventoryRows = parseCsv(readFileSync(new URL("../scripts/data/phase-1-string-inventory.csv", import.meta.url), "utf8"));
  const inventoriedKeys = new Set(inventoryRows
    .filter((row) => row.namespace === "downloads" && row.feature_batch === "downloads" && row.key.startsWith("downloads."))
    .map((row) => row.key));
  const catalogueKeys = [];
  const visit = (value, prefix = "") => {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (typeof child === "string") catalogueKeys.push(`downloads.${path}`);
      else visit(child, path);
    }
  };
  visit(catalogue);

  assert.ok(catalogueKeys.length > 0);
  assert.deepEqual(catalogueKeys.filter((key) => !inventoriedKeys.has(key)), []);
  assert.equal(inventoriedKeys.size, catalogueKeys.length);
});
