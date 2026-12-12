// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readCsv } from "./i18n-csv.mjs";
import { matchesSourcePath, normalizeSourcePath } from "./i18n-path.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDirectory, "..");

try {
  const args = parseArguments(process.argv.slice(2));
  const root = resolve(args.root ?? projectRoot);
  const inventoryPath = resolve(args.inventory ?? join(projectRoot, "scripts", "data", "phase-1-string-inventory.csv"));
  const inventory = await readCsv(inventoryPath);
  const files = await rustSourceFiles(join(root, "src-tauri", "src"));
  const candidates = [];
  for (const filePath of files) {
    const source = await readFile(filePath, "utf8");
    const file = relative(root, filePath).split(sep).join("/");
    candidates.push(...scanRustBoundaries(source, file));
  }

  const report = classifyBoundaries(candidates, inventory, args.batch);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printSummary(report);
  if (report.issueCount > 0) process.exitCode = 1;
} catch (error) {
  console.error(`Unable to audit Rust localization boundaries: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}

function parseArguments(argumentsList) {
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument === "--root" || argument === "--inventory" || argument === "--batch") {
      const value = argumentsList[index + 1];
      if (!value) throw new Error(`Missing value for ${argument}.`);
      options[argument.slice(2)] = value;
      index += 1;
    } else if (argument === "--json") {
      options.json = true;
    } else {
      throw new Error(`Unknown argument "${argument}".`);
    }
  }
  return options;
}

async function rustSourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return rustSourceFiles(path);
    return entry.isFile() && entry.name.endsWith(".rs") ? [path] : [];
  }));
  return nested.flat().sort();
}

function scanRustBoundaries(source, file) {
  const candidates = [];
  const commandPattern = /#\s*\[\s*tauri::command(?:[^\]]*)\]/g;
  for (const annotation of source.matchAll(commandPattern)) {
    const start = (annotation.index ?? 0) + annotation[0].length;
    const following = source.slice(start);
    const functionMatch = /^\s*(?:(?:#\[[^\]]*\])\s*)*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(following);
    if (!functionMatch?.[1]) continue;
    candidates.push(makeCandidate(source, file, start, "command", functionMatch[1]));
  }

  const emitPattern = /\.emit(_to)?\s*\(/g;
  for (const emit of source.matchAll(emitPattern)) {
    const args = readCallArguments(source, (emit.index ?? 0) + emit[0].length);
    const eventExpression = args[emit[1] ? 1 : 0]?.trim();
    const eventName = eventExpression ? normalizeEventName(eventExpression) : undefined;
    if (!eventName) continue;
    candidates.push(makeCandidate(source, file, emit.index ?? 0, "event", eventName));
  }
  return candidates;
}

function readCallArguments(source, start) {
  const args = [];
  let current = "";
  let nesting = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (inString) {
      current += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      current += character;
    } else if (character === "(" || character === "[" || character === "{") {
      nesting += 1;
      current += character;
    } else if (character === ")" && nesting === 0) {
      args.push(current);
      return args;
    } else if ((character === ")" || character === "]" || character === "}") && nesting > 0) {
      nesting -= 1;
      current += character;
    } else if (character === "," && nesting === 0) {
      args.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  return args;
}

function normalizeEventName(expression) {
  const quoted = /^"((?:\\.|[^"\\])*)"$/.exec(expression);
  if (quoted?.[1] !== undefined) return quoted[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(expression)) return expression;
  return undefined;
}

function makeCandidate(source, file, offset, kind, name) {
  const line = source.slice(0, offset).split(/\r\n|\r|\n/).length;
  return { file, line, kind, name };
}

function classifyBoundaries(candidates, inventoryRows, batch) {
  const issues = [];
  const boundaryRows = inventoryRows.filter((row) =>
    row.type === "rust_command" || row.type === "rust_event",
  );
  const availableBatches = new Set(boundaryRows.map((row) => row.feature_batch?.trim()).filter(Boolean));
  if (batch && !availableBatches.has(batch)) throw new Error(`Unknown feature batch "${batch}".`);

  const scopedCandidates = batch
    ? candidates.filter((candidate) => {
      const matchingRows = boundaryRows.filter((row) => matchesBoundary(row, candidate));
      return matchingRows.some((row) => row.feature_batch?.trim() === batch);
    })
    : candidates;

  for (const candidate of scopedCandidates) {
    const expectedType = candidate.kind === "command" ? "rust_command" : "rust_event";
    const matches = boundaryRows.filter((row) =>
      row.type === expectedType
      && matchesBoundary(row, candidate)
      && (!batch || row.feature_batch?.trim() === batch),
    );
    if (matches.length === 0) {
      issues.push({
        ...candidate,
        code: "unclassified_rust_boundary",
        message: "Tauri command/event boundary is not present in the reviewed inventory.",
      });
      continue;
    }

    for (const row of matches) {
      if (!isReviewedBoundaryClassification(row.classification)) {
        issues.push({
          ...candidate,
          code: "invalid_rust_boundary_classification",
          message: `Unsupported boundary classification "${row.classification ?? ""}".`,
        });
      } else if (isNonUiBoundary(row.classification) && !(row.reason ?? "").trim()) {
        issues.push({
          ...candidate,
          code: "invalid_rust_boundary_exclusion",
          message: "Non-UI Rust boundary must include a review reason.",
        });
      }
    }
  }

  return {
    ...(batch ? { batch } : {}),
    candidateCount: scopedCandidates.length,
    candidates: scopedCandidates,
    issueCount: issues.length,
    issues,
  };
}

function matchesBoundary(row, candidate) {
  const expectedType = candidate.kind === "command" ? "rust_command" : "rust_event";
  return row.type === expectedType
    && row.component_or_function === candidate.name
    && normalizeSourceFiles(row.source_file)
      .some((path) => matchesSourcePath(path, candidate.file));
}

function normalizeSourceFiles(value) {
  return (value ?? "").split(";").map(normalizeSourcePath);
}

function isReviewedBoundaryClassification(classification) {
  return [
    "application_ui",
    "interpolated_application_ui",
    "external",
    "external_data",
    "machine_identifier",
    "technical_diagnostic",
    "user_data",
    "excluded",
  ].includes(classification ?? "");
}

function isNonUiBoundary(classification) {
  return [
    "external",
    "external_data",
    "machine_identifier",
    "technical_diagnostic",
    "user_data",
    "excluded",
  ].includes(classification ?? "");
}

function printSummary(report) {
  const summary = report.issueCount
    ? `${report.issueCount} unreviewed/invalid boundary issue(s)`
    : "no boundary coverage issues";
  console.log(`Rust localization boundary audit${report.batch ? ` (${report.batch})` : ""}: ${report.candidateCount} candidate(s); ${summary}.`);
}
