// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const sourceArgumentIndex = process.argv.indexOf("--sources");
const sourceRoot = sourceArgumentIndex >= 0
  ? resolve(process.argv[sourceArgumentIndex + 1])
  : process.env.FABLE_MODERATION_SOURCES
    ? resolve(process.env.FABLE_MODERATION_SOURCES)
    : null;
if (!sourceRoot) {
  throw new Error("Provide the pinned dataset snapshots with --sources <directory>.");
}
const outputRoot = resolve(process.argv.includes("--output")
  ? process.argv[process.argv.indexOf("--output") + 1]
  : join(root, "src-tauri", "resources", "moderation"));

const sourceRepositories = [
  ["LDNOOBW", "https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words", join(sourceRoot, "ldnoobw"), "5faf2ba42d7b1c0977169ec3611df25a3c08eb13", "Creative Commons Attribution 4.0 International"],
  ["SURGE_AI", "https://github.com/mod-tc/profanity", join(sourceRoot, "surge-ai"), "db99278fc4c2e5238a4285558fb072cc21420e04", "MIT"],
  ["PROFANITY_CSV", "https://github.com/4troDev/profanity.csv", join(sourceRoot, "profanity-csv"), "402f12c87cc4b06cbdd9577824a4a4cb8af6b38b", "MIT"],
  ["CLEANWORD", "https://github.com/NabarupDev/cleanword", join(sourceRoot, "cleanword"), "1e98ef6815e7241cd7513356c4da93c34d6aa039", "MIT"],
  ["INDONESIAN_SUPPLEMENT", "https://github.com/abaron/bad-words", join(sourceRoot, "indonesian"), "eae672d2647331676973488ca014349837414b56", "MIT"],
];

for (const [name, , directory, expectedCommit] of sourceRepositories) {
  const actualCommit = execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (actualCommit !== expectedCommit) {
    throw new Error(`${name} must be pinned at ${expectedCommit}; found ${actualCommit}.`);
  }
  const status = execFileSync("git", ["-C", directory, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
  if (status.trim()) throw new Error(`${name} snapshot has uncommitted changes.`);
}

const languages = ["en", "hi", "es", "pt", "ru", "de", "fr", "it", "bn", "ur", "ar", "tr", "pl", "nl", "id"];
const languageNames = {
  en: "English",
  hi: "Hindi",
  es: "Spanish",
  pt: "Portuguese",
  ru: "Russian",
  de: "German",
  fr: "French",
  it: "Italian",
  bn: "Bengali",
  ur: "Urdu",
  ar: "Arabic",
  tr: "Turkish",
  pl: "Polish",
  nl: "Dutch",
  id: "Indonesian",
};
function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  const fields = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === "," && !quoted) {
      fields.push(field);
      field = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      fields.push(field);
      row = fields.splice(0, fields.length);
      if (row.some((value) => value.length > 0)) rows.push(row);
      field = "";
      if (character === "\r" && text[index + 1] === "\n") index += 1;
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error("Dataset CSV contains an unterminated quoted field.");
  fields.push(field);
  row = fields;
  if (row.some((value) => value.length > 0)) rows.push(row);
  return rows;
}

function categoryFromSurge(value) {
  const normalized = value.toLowerCase();
  if (normalized.includes("racial") || normalized.includes("ethnic")) return "racial_ethnic_discrimination";
  if (normalized.includes("sexual orientation") || normalized.includes("gender")) return "gender_based_harassment";
  if (normalized.includes("sexual")) return "sexual_content";
  if (normalized.includes("bodily") || normalized.includes("excrement")) return "vulgar_language";
  if (normalized.includes("disability")) return "disability_based_harassment";
  if (normalized.includes("religious")) return "religious_hatred";
  if (normalized.includes("terror")) return "terrorist_references";
  if (normalized.includes("violence")) return "violent_extremism";
  return "unknown";
}

const sourceStats = new Map();
function sourceStatsFor(name) {
  if (!sourceStats.has(name)) {
    sourceStats.set(name, {
      name,
      candidateTerms: 0,
      eligible: 0,
      rejectedInvalidLength: 0,
      rejectedSpaces: 0,
      rejectedUnsupportedSymbols: 0,
      rejectedUnicode: 0,
      rejectedControl: 0,
      duplicatesRemoved: 0,
      uniqueContributions: 0,
    });
  }
  return sourceStats.get(name);
}

const dictionaries = new Map(languages.map((language) => [language, new Map()]));
const perLanguageStats = new Map(languages.map((language) => [language, {
  language,
  name: languageNames[language],
  candidateTerms: 0,
  eligible: 0,
  duplicatesRemoved: 0,
  finalUnique: 0,
}]));

function classifySourceEntry(language, term, source, category = "unknown", severity = "unknown") {
  const stats = perLanguageStats.get(language);
  const sourceStat = sourceStatsFor(source);
  sourceStat.candidateTerms += 1;
  if (stats) stats.candidateTerms += 1;

  if (typeof term !== "string") {
    sourceStat.rejectedControl += 1;
    return;
  }
  if (/\r|\n|\u0000/.test(term) || /[\u0001-\u001F\u007F]/.test(term)) {
    sourceStat.rejectedControl += 1;
    return;
  }
  if (term.includes(" ")) {
    sourceStat.rejectedSpaces += 1;
    return;
  }
  if (term.length < 3 || term.length > 16) {
    sourceStat.rejectedInvalidLength += 1;
    return;
  }
  if (!/^[A-Za-z0-9_]+$/.test(term)) {
    if (/[^\x00-\x7F]/.test(term)) sourceStat.rejectedUnicode += 1;
    else sourceStat.rejectedUnsupportedSymbols += 1;
    return;
  }
  const canonical = term.toLowerCase();
  sourceStat.eligible += 1;
  if (stats) stats.eligible += 1;
  const dictionary = dictionaries.get(language);
  if (!dictionary) return;
  if (dictionary.has(canonical)) {
    const existing = dictionary.get(canonical);
    if (!existing.sources.includes(source)) existing.sources.push(source);
    if (existing.category === "unknown" && category !== "unknown") existing.category = category;
    if (existing.severity === "unknown" && severity !== "unknown") existing.severity = severity;
    sourceStat.duplicatesRemoved += 1;
    if (stats) stats.duplicatesRemoved += 1;
    return;
  }
  const before = dictionary.size;
  const matchPolicy = canonical.length <= 4 ? "exact" : canonical.includes("_") ? "segment" : "normalized";
  dictionary.set(canonical, {
    term: canonical,
    language,
    category,
    severity,
    matchPolicy,
    sources: [source],
  });
  if (dictionary.size === before) return;
  sourceStat.uniqueContributions += 1;
}

function readPlainFile(directory, filename, language, source, category = "unknown") {
  const path = join(directory, filename);
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    classifySourceEntry(language, rawLine, source, category);
  }
}

// LDNOOBW plain-language files.
const ldnoobw = join(sourceRoot, "ldnoobw");
for (const language of languages) {
  if (!["en", "hi", "es", "pt", "ru", "de", "fr", "it", "ar", "tr", "pl", "nl"].includes(language)) continue;
  const path = join(ldnoobw, language);
  if (existsSync(path)) readPlainFile(ldnoobw, language, language, "LDNOOBW");
}

// Surge AI categorized CSV.
const surgeCsv = join(sourceRoot, "surge-ai", "profanity_en.csv");
{
  const [header, ...records] = parseCsv(readFileSync(surgeCsv, "utf8"));
  if (!header?.includes("text")) throw new Error("Surge AI CSV has no text column.");
  for (const fields of records) {
    const row = Object.fromEntries(header.map((key, index) => [key, fields[index] ?? ""]));
    if (!row.text.trim()) continue;
    const category = categoryFromSurge(row.category_1 || "");
    const severity = row.severity_description || "unknown";
    classifySourceEntry("en", row.text, "SURGE_AI", category, severity);
    for (const canonical of [row.canonical_form_1, row.canonical_form_2, row.canonical_form_3]) {
      if (canonical) classifySourceEntry("en", canonical, "SURGE_AI", category, severity);
    }
  }
}

// Profanity.csv named language CSV files.
const csvRoot = join(sourceRoot, "profanity-csv");
const csvLanguages = {
  English: "en",
  Hindi: "hi",
  Spanish: "es",
  Portuguese: "pt",
  Russian: "ru",
  German: "de",
  French: "fr",
  Bengali: "bn",
  Urdu: "ur",
  Arabic: "ar",
};
for (const [filenameLanguage, language] of Object.entries(csvLanguages)) {
  const path = join(csvRoot, `${filenameLanguage}.csv`);
  if (!existsSync(path)) continue;
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const term = rawLine.trim();
    if (!term) continue;
    classifySourceEntry(language, term, "PROFANITY_CSV");
  }
}

// Cleanword static JavaScript data: parse arrays without executing repository code.
const cleanwordRoot = join(sourceRoot, "cleanword");
const cleanwordJs = readFileSync(join(cleanwordRoot, "src", "abuse_words.js"), "utf8");
const cleanwordLanguages = {
  english: "en",
  hindi: "hi",
  bengali: "bn",
  urdu: "ur",
};
let cleanwordLanguage = null;
for (const line of cleanwordJs.split(/\r?\n/)) {
  const languageMarker = line.match(/^\s*"([^"]+)",?\s*$/);
  if (languageMarker) {
    const candidate = cleanwordLanguages[languageMarker[1]];
    if (candidate) {
      cleanwordLanguage = candidate;
      continue;
    }
  }
  if (!cleanwordLanguage) continue;
  if (/^\s*\],\s*$/.test(line) || /^\s*\],?\s*$/.test(line)) {
    cleanwordLanguage = null;
    continue;
  }
  const wordMatch = line.match(/^\s*"([^"]+)",?\s*$/);
  if (wordMatch) classifySourceEntry(cleanwordLanguage, wordMatch[1], "CLEANWORD");
  if (/^\s*\],\s*$/.test(line) || /^\s*\]\s*,?\s*$/.test(line)) {
    cleanwordLanguage = null;
  }
}

// Indonesian supplemental plain category files.
const indonesianRoot = join(sourceRoot, "indonesian", "id");
for (const file of readdirSync(indonesianRoot)) {
  if (!file.startsWith("id.") || !file.endsWith(".txt")) continue;
  const categoryName = file.replace("id.", "").replace(".txt", "");
  const category = categoryName === "hate_speech"
    ? "racial_ethnic_discrimination"
    : categoryName === "sexual"
      ? "sexual_content"
      : categoryName === "harassment"
        ? "bullying"
        : categoryName === "profanity"
          ? "profanity"
          : categoryName === "violence"
            ? "violent_extremism"
            : "unknown";
  readPlainFile(indonesianRoot, file, "id", "INDONESIAN_SUPPLEMENT", category);
}

mkdirSync(join(outputRoot, "dictionaries"), { recursive: true });
mkdirSync(join(outputRoot, "licenses"), { recursive: true });

const reservedNames = [
  "FableLauncher",
  "FableSupport",
  "FableAdmin",
  "FableOfficial",
  "WispStudios",
  "WispSupport",
  "WispAdmin",
  "OfficialSupport",
];
writeFileSync(
  join(outputRoot, "reserved-names.json"),
  `${JSON.stringify(reservedNames, null, 2)}\n`,
  "utf8",
);

const exceptions = [
  "assassin",
  "classicgamer",
  "scunthorpe",
  "bassplayer",
  "grassblock",
  "nightknight",
  "dark2026",
  "shadowwolf",
  "player123",
  "wispplayer",
];
writeFileSync(
  join(outputRoot, "exceptions.json"),
  `${JSON.stringify(exceptions, null, 2)}\n`,
  "utf8",
);

writeFileSync(
  join(outputRoot, "normalization.json"),
  `${JSON.stringify({
    numberSubstitutions: { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t" },
    removeUnderscoresForSegments: true,
    repeatedCharacterPolicy: "collapse_runs_to_single_character",
  }, null, 2)}\n`,
  "utf8",
);

const dictionaryHashes = {};
const allTerms = new Set();
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
for (const language of languages) {
  const dictionary = dictionaries.get(language);
  const entries = [...dictionary.values()].sort((left, right) => compareText(left.term, right.term));
  const stats = perLanguageStats.get(language);
  stats.finalUnique = entries.length;
  for (const entry of entries) allTerms.add(entry.term);
  if (stats.candidateTerms < stats.eligible) {
    throw new Error(`Candidate counts do not reconcile for ${language}.`);
  }
  if (stats.eligible !== stats.finalUnique + stats.duplicatesRemoved) {
    throw new Error(`Import counts do not reconcile for ${language}.`);
  }
  const payload = `${JSON.stringify({ language, entries }, null, 2)}\n`;
  const path = join(outputRoot, "dictionaries", `${language}.json`);
  writeFileSync(path, payload, "utf8");
  dictionaryHashes[language] = sha256(payload);
}

for (const stats of sourceStats.values()) {
  const rejected = stats.rejectedInvalidLength
    + stats.rejectedSpaces
    + stats.rejectedUnsupportedSymbols
    + stats.rejectedUnicode
    + stats.rejectedControl;
  if (stats.candidateTerms !== stats.eligible + rejected) {
    throw new Error(`Import counts do not reconcile for ${stats.name}.`);
  }
}

const totalLanguageEntries = languages.reduce(
  (total, language) => total + perLanguageStats.get(language).finalUnique,
  0,
);
const sourceUniqueContributions = [...sourceStats.values()]
  .reduce((total, stats) => total + stats.uniqueContributions, 0);
if (sourceUniqueContributions !== totalLanguageEntries) {
  throw new Error("Per-source unique contributions do not match the final language totals.");
}

const supportResourceHashes = Object.fromEntries(
  [
    ["reservedNames", "reserved-names.json"],
    ["exceptions", "exceptions.json"],
    ["normalization", "normalization.json"],
  ].map(([name, filename]) => [
    name,
    sha256(readFileSync(join(outputRoot, filename))),
  ]),
);

const manifest = {
  schemaVersion: 1,
  moderationDataVersion: "2026.12.23",
  sources: sourceRepositories.map(([name, url, , commit, license]) => ({
    name,
    url,
    commit,
    license,
  })),
  importMethodology: "Fable-owned pinned text/CSV/static-JavaScript parsing; strict ASCII 3-16 eligibility; lowercase deduplication; username-boundary matching.",
  languageNames,
  languageCounts: Object.fromEntries(
    languages.map((language) => [language, perLanguageStats.get(language).finalUnique]),
  ),
  dictionaryHashes,
  supportResourceHashes,
};
writeFileSync(join(outputRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

const licenseMappings = [
  ["LDNOOBW-LICENSE.txt", join(ldnoobw, "LICENSE")],
  ["SURGE-AI-LICENSE.txt", join(sourceRoot, "surge-ai", "LICENSE")],
  ["PROFANITY-CSV-LICENSE.txt", join(csvRoot, "LICENSE")],
  ["CLEANWORD-LICENSE.txt", join(cleanwordRoot, "LICENSE")],
  ["INDONESIAN-LICENSE.txt", join(sourceRoot, "indonesian", "LICENSE")],
];
for (const [filename, sourcePath] of licenseMappings) {
  copyFileSync(sourcePath, join(outputRoot, "licenses", filename));
}

writeFileSync(
  join(outputRoot, "licenses", "ATTRIBUTION.md"),
  `# Moderation data attribution\n\n${sourceRepositories.map(([name, url, , commit, license]) =>
    `- ${name}: ${url} (commit ${commit}, ${license})`).join("\n")}\n`,
  "utf8",
);

const report = {
  sourceStats: [...sourceStats.values()].sort((left, right) => compareText(left.name, right.name)),
  perLanguageStats: [...perLanguageStats.values()].sort((left, right) => compareText(left.language, right.language)),
  totalLanguageEntries,
  globallyDistinctTerms: allTerms.size,
  termsSharedAcrossLanguages: totalLanguageEntries - allTerms.size,
};
writeFileSync(
  join(outputRoot, "import-report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
  "utf8",
);

console.log(JSON.stringify(report, null, 2));
