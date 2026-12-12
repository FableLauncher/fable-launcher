// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import {
  VALIDATION_NAMESPACES,
  validateLocaleCatalogue,
  validateNamespaceParity,
} from "../src/i18n/validation.ts";
import { SUPPORTED_LOCALES } from "../src/i18n/localeDetection.ts";
import { readCsv } from "./i18n-csv.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDirectory, "..");
const localeRoot = join(projectRoot, "src", "i18n", "locales");
const inventoryPath = join(projectRoot, "scripts", "data", "phase-1-string-inventory.csv");
const reportPath = join(projectRoot, ".copilot", "plans", "reports", "phase-1-translation-report.md");
const args = parseArguments(process.argv.slice(2));

if (args.error) {
  console.error(args.error);
  process.exitCode = 2;
} else {
  try {
    const report = await createReport(args);
    const markdown = renderMarkdownReport(report);
    if (!args.batch) {
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(reportPath, markdown, "utf8");
    }

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printSummary(report, !args.batch);
    }

    if (!report.passed) process.exitCode = 1;
  } catch (error) {
    console.error(`Unable to validate translation catalogues: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}

function parseArguments(argumentList) {
  const options = { strict: false, json: false };
  for (let index = 0; index < argumentList.length; index += 1) {
    const argument = argumentList[index];
    if (argument === "--strict") options.strict = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--batch") {
      const batch = argumentList[index + 1];
      if (!batch) return { error: "Missing value for --batch." };
      options.batch = batch;
      index += 1;
    } else {
      return { error: `Unknown argument(s): ${argument}` };
    }
  }
  return options;
}

async function createReport(args) {
  const { strict, batch } = args;
  const inventory = await readCsv(inventoryPath);
  const entries = await readdir(localeRoot, { withFileTypes: true });
  const localeDirectories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const localeNamespaces = {};

  for (const locale of localeDirectories) {
    const files = await readdir(join(localeRoot, locale), { withFileTypes: true });
    localeNamespaces[locale] = files
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name.slice(0, -".json".length))
      .sort();
  }

  const parity = validateNamespaceParity({
    expectedLocales: SUPPORTED_LOCALES,
    expectedNamespaces: [...VALIDATION_NAMESPACES],
    localeNamespaces,
  });
  const namespaceIssues = parity.issues;
  const resultsByLocale = new Map(SUPPORTED_LOCALES.map((locale) => [locale, []]));

  for (const locale of SUPPORTED_LOCALES) {
    for (const namespace of VALIDATION_NAMESPACES) {
      const englishPath = join(localeRoot, "en", `${namespace}.json`);
      const translatedPath = join(localeRoot, locale, `${namespace}.json`);
      const requiredKeys = batch ? keysForBatch(inventory, batch, namespace) : undefined;
      if (batch && requiredKeys?.length === 0) continue;
      const englishJson = await readCatalogue(englishPath);
      const translatedJson = locale === "en" ? englishJson : await readCatalogue(translatedPath);
      if (englishJson === undefined || translatedJson === undefined) continue;

      resultsByLocale.get(locale).push(validateLocaleCatalogue({
        locale,
        namespace,
        englishJson,
        translatedJson,
        ...(requiredKeys === undefined ? {} : { requiredKeys }),
      }));
    }
  }

  const englishTotal = resultsByLocale.get("en")
    .reduce((total, result) => total + result.englishKeys.length, 0);
  const locales = Object.fromEntries(SUPPORTED_LOCALES.map((locale) => {
    const results = resultsByLocale.get(locale);
    const keyCount = results.reduce((total, result) => total + result.translatedKeys.length, 0);
    const translatedCount = results.reduce((total, result) => total + result.translatedCount, 0);
    const untranslatedCount = Math.max(0, englishTotal - translatedCount);
    const issues = [
      ...results.flatMap((result) => result.issues),
      ...namespaceIssues.filter((issue) => issue.locale === locale),
    ];
    const invalidCount = issues.filter((issue) => !isPreparationIncomplete(issue)).length;
    const namespaces = Object.fromEntries(VALIDATION_NAMESPACES.map((namespace) => {
      const englishResult = resultsByLocale.get("en").find((result) => result.namespace === namespace);
      const result = results.find((entry) => entry.namespace === namespace);
      const namespaceIssuesForLocale = [
        ...(result?.issues ?? []),
        ...namespaceIssues.filter((issue) => issue.locale === locale && issue.namespace === namespace),
      ];
      const requiredCount = englishResult?.englishKeys.length ?? 0;
      const namespaceTranslatedCount = result?.translatedCount ?? 0;

      return [namespace, {
        requiredCount,
        translatedCount: namespaceTranslatedCount,
        missingCount: Math.max(0, requiredCount - namespaceTranslatedCount),
        invalidCount: namespaceIssuesForLocale.filter((issue) => !isPreparationIncomplete(issue)).length,
      }];
    }));

    return [locale, {
      locale,
      keyCount,
      translatedCount,
      untranslatedCount,
      completionPercent: englishTotal === 0 ? 100 : roundPercent((translatedCount / englishTotal) * 100),
      invalidCount,
      namespaces,
      issues,
      untranslatedKeys: [...new Set(results.flatMap((result) =>
        result.englishKeys
          .filter((key) => result.issues.some((issue) =>
            issue.key === key && ["empty_value", "placeholder_value", "missing_key", "interpolation_mismatch"].includes(issue.code),
          ))
          .map((key) => `${result.namespace}.${key}`),
      ))].sort(),
    }];
  }));
  const allIssues = [
    ...SUPPORTED_LOCALES.flatMap((locale) => locales[locale].issues),
    ...namespaceIssues.filter((issue) => !SUPPORTED_LOCALES.includes(issue.locale)),
  ];
  const invalidCount = allIssues.filter((issue) => !isPreparationIncomplete(issue)).length;
  const sourceAudit = runSourceAudit(batch);
  const rustBoundaryAudit = runRustBoundaryAudit(batch, inventory);
  const incompleteLocales = Object.values(locales).filter((locale) => locale.untranslatedCount > 0);
  const hasStructuralErrors = invalidCount > 0;
  const strictPassed = !hasStructuralErrors
    && incompleteLocales.length === 0
    && sourceAudit.issueCount === 0
    && rustBoundaryAudit.issueCount === 0;
  const passed = strict ? strictPassed : !hasStructuralErrors;

  return {
    ...(batch ? { batch } : {}),
    mode: strict ? "strict" : "preparation",
    generatedAt: new Date().toISOString().slice(0, 10),
    englishTotal,
    locales,
    invalidCount,
    incompleteLocaleCount: incompleteLocales.length,
    sourceAudit,
    rustBoundaryAudit,
    strictPassed,
    issues: allIssues,
    passed,
  };
}

function runSourceAudit(batch) {
  const argumentsList = [join(scriptDirectory, "audit-i18n-source.mjs"), "--json"];
  if (batch) argumentsList.push("--batch", batch);
  const result = spawnSync(process.execPath, argumentsList, {
    cwd: projectRoot,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!result.stdout.trim()) {
    throw new Error(result.stderr.trim() || "Source audit did not return a report.");
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(result.stderr.trim() || `Source audit exited with status ${result.status}.`);
  }
  return JSON.parse(result.stdout);
}

function keysForBatch(inventory, batch, namespace) {
  const namespacePrefix = `${namespace}.`;
  return [...new Set(inventory
    .filter((row) =>
      row.feature_batch?.trim() === batch
      && row.namespace?.trim() === namespace
      && ["application_ui", "interpolated_application_ui"].includes(row.classification?.trim()),
    )
    .map((row) => row.key?.trim() ?? "")
    .filter((key) => key.startsWith(namespacePrefix))
    .map((key) => key.slice(namespacePrefix.length)))];
}

function runRustBoundaryAudit(batch, inventory) {
  const boundaryBatches = new Set(inventory
    .filter((row) => row.type === "rust_command" || row.type === "rust_event")
    .map((row) => row.feature_batch?.trim())
    .filter(Boolean));
  if (batch && !boundaryBatches.has(batch)) {
    return { candidateCount: 0, issueCount: 0, candidates: [], issues: [], skipped: true };
  }
  const argumentsList = [join(scriptDirectory, "audit-i18n-rust-boundaries.mjs"), "--json"];
  if (batch) argumentsList.push("--batch", batch);
  const result = spawnSync(process.execPath, argumentsList, {
    cwd: projectRoot,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!result.stdout.trim()) {
    throw new Error(result.stderr.trim() || "Rust boundary audit did not return a report.");
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(result.stderr.trim() || `Rust boundary audit exited with status ${result.status}.`);
  }
  return JSON.parse(result.stdout);
}

async function readCatalogue(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function printSummary(report, includeReportPath) {
  console.log(`i18n ${report.mode} validation ${report.passed ? "passed" : "failed"}`);
  console.log(`English source keys: ${report.englishTotal}; structural issues: ${report.invalidCount}`);
  console.log(`Source candidates: ${report.sourceAudit.candidateCount}; source coverage issues: ${report.sourceAudit.issueCount}`);
  console.log(
    `Rust boundaries: ${report.rustBoundaryAudit.candidateCount}; ` +
    `boundary coverage issues: ${report.rustBoundaryAudit.issueCount}` +
    `${report.rustBoundaryAudit.skipped ? " (outside selected batch)" : ""}`,
  );
  for (const locale of Object.values(report.locales)) {
    console.log(
      `${locale.locale}: ${locale.keyCount} keys, ${locale.translatedCount} translated, ` +
      `${locale.untranslatedCount} untranslated (${locale.completionPercent}%), ${locale.invalidCount} invalid`,
    );
  }

  if (report.incompleteLocaleCount > 0) {
    console.log(`Strict translation status: ${report.incompleteLocaleCount} locale(s) are incomplete.`);
  }
  for (const issue of report.issues) {
    console.log(`  ${issue.code}: ${issue.locale}${issue.namespace ? `/${issue.namespace}` : ""}${issue.key ? `/${issue.key}` : ""} — ${issue.message}`);
  }
  if (includeReportPath) console.log(`Report written to ${reportPath}`);
}

function renderMarkdownReport(report) {
  const localeRows = Object.values(report.locales).map((locale) =>
    `| ${locale.locale} | ${locale.keyCount} | ${locale.translatedCount} | ${locale.untranslatedCount} | ${locale.completionPercent}% | ${locale.invalidCount} |`,
  );
  const namespaceRows = Object.values(report.locales).flatMap((locale) =>
    Object.entries(locale.namespaces).map(([namespace, coverage]) =>
      `| ${locale.locale} | ${namespace} | ${coverage.requiredCount} | ${coverage.translatedCount} | ${coverage.missingCount} | ${coverage.invalidCount} |`,
    ),
  );
  const issueCounts = new Map();
  for (const issue of report.issues) issueCounts.set(issue.code, (issueCounts.get(issue.code) ?? 0) + 1);
  const issueSummary = issueCounts.size
    ? [...issueCounts].sort(([left], [right]) => left.localeCompare(right)).map(([code, count]) => `- \`${code}\`: ${count}`).join("\n")
    : "- No validation issues.";
  const sourceIssueCounts = new Map();
  for (const issue of report.sourceAudit.issues) {
    sourceIssueCounts.set(issue.code, (sourceIssueCounts.get(issue.code) ?? 0) + 1);
  }
  const sourceIssueSummary = sourceIssueCounts.size
    ? [...sourceIssueCounts].map(([code, count]) => `- \`${code}\`: ${count}`).join("\n")
    : "- No source coverage issues.";
  const untranslated = Object.values(report.locales).flatMap((locale) =>
    locale.untranslatedKeys.map((key) => `- \`${locale.locale}\`: \`${key}\``),
  );

  return [
    "# Phase 2 Localization Coverage Report",
    "",
    `Generated: ${report.generatedAt}`,
    "",
    `- English source keys: **${report.englishTotal}**`,
    `- Structural invalid count: **${report.invalidCount}**`,
    `- Preparation validation: **${report.invalidCount === 0 ? "PASS" : "FAIL"}**`,
    `- Strict validation: **${report.strictPassed ? "PASS" : "INCOMPLETE"}**`,
    "",
    "## Locale Progress",
    "",
    "| Locale | Catalogue keys | Translated | Untranslated | Completion | Invalid |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...localeRows,
    "",
    "## Namespace Coverage",
    "",
    "| Locale | Namespace | Required | Translated | Missing | Invalid |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...namespaceRows,
    "",
    "## Source Coverage",
    "",
    `- Candidate occurrences: **${report.sourceAudit.candidateCount}**`,
    `- Unclassified or untranslated findings: **${report.sourceAudit.issueCount}**`,
    `- Rust command/event boundaries: **${report.rustBoundaryAudit.candidateCount}**`,
    `- Unreviewed Rust boundaries: **${report.rustBoundaryAudit.issueCount}**`,
    "",
    sourceIssueSummary,
    "",
    "Preparation mode reports catalogue and source-audit progress without treating incomplete translations as structural errors. " +
      "Strict validation passes only when every required key is translated and all source candidates are reviewed.",
    "",
    "## Issue Counts",
    "",
    issueSummary,
    "",
    "## Untranslated Keys",
    "",
    ...(untranslated.length ? untranslated : ["- None."]),
    "",
  ].join("\n");
}

function roundPercent(value) {
  return Math.round(value * 100) / 100;
}

function isPreparationIncomplete(issue) {
  return issue.locale !== "en" && ["empty_value", "placeholder_value"].includes(issue.code);
}
