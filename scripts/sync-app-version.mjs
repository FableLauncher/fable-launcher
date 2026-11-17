// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function isValidAppVersion(version) {
  return typeof version === "string" && SEMVER_PATTERN.test(version);
}

function propertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function objectProperties(object, key) {
  return object.properties.filter((property) =>
    ts.isPropertyAssignment(property) && propertyNameText(property.name) === key,
  );
}

function assertUniqueObjectProperties(node, label) {
  if (ts.isObjectLiteralExpression(node)) {
    const seen = new Set();
    for (const property of node.properties) {
      const key = ts.isPropertyAssignment(property) ? propertyNameText(property.name) : undefined;
      if (key !== undefined && seen.has(key)) throw new Error(`${label} contains a duplicate "${key}" property.`);
      if (key !== undefined) seen.add(key);
    }
  }
  ts.forEachChild(node, (child) => assertUniqueObjectProperties(child, label));
}

export async function readAppVersion(rootDirectory = resolve(import.meta.dirname, "..")) {
  const configPath = resolve(rootDirectory, "src/config/appVersion.ts");
  const source = await readFile(configPath, "utf8");
  const sourceFile = ts.createSourceFile(configPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (sourceFile.parseDiagnostics.length > 0) throw new Error("src/config/appVersion.ts contains malformed TypeScript.");

  const declarations = sourceFile.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .filter((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === "APP_VERSION");
  if (declarations.length !== 1) throw new Error(`Expected exactly one APP_VERSION declaration in ${configPath}.`);

  const assertion = declarations[0].initializer;
  if (!assertion || !ts.isAsExpression(assertion) || assertion.type.getText(sourceFile) !== "const") {
    throw new Error('APP_VERSION must use an "as const" object literal.');
  }
  const initializer = assertion.expression;
  if (!ts.isObjectLiteralExpression(initializer)) throw new Error("APP_VERSION must be an object literal in src/config/appVersion.ts.");
  assertUniqueObjectProperties(initializer, "APP_VERSION");
  if (initializer.properties.length !== 2 || initializer.properties.some((property) => !ts.isPropertyAssignment(property))) {
    throw new Error("APP_VERSION must contain exactly the version and beta properties.");
  }

  const versions = objectProperties(initializer, "version");
  const betas = objectProperties(initializer, "beta");
  if (versions.length !== 1 || !ts.isStringLiteral(versions[0].initializer) || !isValidAppVersion(versions[0].initializer.text)) {
    throw new Error("APP_VERSION.version must be a valid SemVer string.");
  }
  if (betas.length !== 1 || !ts.isBooleanLiteral(betas[0].initializer)) {
    throw new Error("APP_VERSION.beta must be the boolean literal true or false.");
  }
  return { version: versions[0].initializer.text, beta: betas[0].initializer.kind === ts.SyntaxKind.TrueKeyword };
}

function jsonPropertyName(name) {
  return ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;
}

function assertUniqueJsonProperties(node, filePath) {
  if (ts.isObjectLiteralExpression(node)) {
    const seen = new Set();
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) throw new Error(`${filePath} contains an unsupported JSON property.`);
      const key = jsonPropertyName(property.name);
      if (key === undefined) throw new Error(`${filePath} contains an invalid JSON property name.`);
      if (seen.has(key)) throw new Error(`${filePath} contains a duplicate "${key}" property.`);
      seen.add(key);
    }
  }
  ts.forEachChild(node, (child) => assertUniqueJsonProperties(child, filePath));
}

function parseJsonObject(content, filePath) {
  try {
    JSON.parse(content);
  } catch {
    throw new Error(`${filePath} is not valid JSON.`);
  }
  const sourceFile = ts.parseJsonText(filePath, content);
  const root = sourceFile.statements[0]?.expression;
  if (sourceFile.parseDiagnostics.length > 0 || !root || !ts.isObjectLiteralExpression(root)) {
    throw new Error(`${filePath} must contain a JSON object.`);
  }
  assertUniqueJsonProperties(root, filePath);
  return { sourceFile, root };
}

function updateJsonStringFields(content, filePath, fields) {
  const { sourceFile, root } = parseJsonObject(content, filePath);
  const replacements = [];
  for (const { path, value } of fields) {
    let object = root;
    for (const segment of path.slice(0, -1)) {
      const matches = objectProperties(object, segment);
      if (matches.length !== 1 || !ts.isObjectLiteralExpression(matches[0].initializer)) {
        throw new Error(`Unable to locate ${path.join(".")} in ${filePath}.`);
      }
      object = matches[0].initializer;
    }
    const matches = objectProperties(object, path.at(-1));
    if (matches.length !== 1 || !ts.isStringLiteral(matches[0].initializer)) {
      throw new Error(`Expected exactly one string field ${path.join(".")} in ${filePath}.`);
    }
    const literal = matches[0].initializer;
    if (literal.text !== value) replacements.push({ start: literal.getStart(sourceFile), end: literal.getEnd(), text: JSON.stringify(value) });
  }

  let updated = content;
  for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
    updated = `${updated.slice(0, replacement.start)}${replacement.text}${updated.slice(replacement.end)}`;
  }
  return updated;
}

function updateCargoPackageVersion(content, filePath, version) {
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const packageHeaders = lines.map((line, index) => /^\[package\]\r?\n?$/.test(line) ? index : -1).filter((index) => index !== -1);
  if (packageHeaders.length !== 1) throw new Error(`Expected exactly one [package] section in ${filePath}.`);
  const start = packageHeaders[0] + 1;
  const end = lines.findIndex((line, index) => index >= start && /^\[/.test(line));
  const packageEnd = end === -1 ? lines.length : end;
  const versionLines = [];
  for (let index = start; index < packageEnd; index += 1) {
    if (/^\s*version\s*=\s*"[^"\r\n]+"\s*(?:#.*)?\r?\n?$/.test(lines[index])) versionLines.push(index);
  }
  if (versionLines.length !== 1) throw new Error(`Expected exactly one [package].version in ${filePath}.`);
  lines[versionLines[0]] = lines[versionLines[0]].replace(
    /^(\s*version\s*=\s*")[^"\r\n]+("[^\r\n]*?)(\r?\n)?$/,
    (_match, prefix, suffix, newline = "") => `${prefix}${version}${suffix}${newline}`,
  );
  return lines.join("");
}

function updateCargoLockVersion(content, filePath, version) {
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const packageHeaders = lines.map((line, index) => /^\[\[package\]\]\r?\n?$/.test(line) ? index : -1).filter((index) => index !== -1);
  const matches = [];
  for (let position = 0; position < packageHeaders.length; position += 1) {
    const start = packageHeaders[position];
    const end = packageHeaders[position + 1] ?? lines.length;
    const names = [];
    for (let index = start + 1; index < end; index += 1) {
      const name = lines[index].match(/^name\s*=\s*"([^"]+)"\s*\r?\n?$/);
      if (name) names.push(name[1]);
    }
    if (!names.includes("fable-launcher")) continue;
    const versions = [];
    for (let index = start + 1; index < end; index += 1) {
      if (/^version\s*=\s*"[^"\r\n]+"\s*\r?\n?$/.test(lines[index])) versions.push(index);
    }
    if (versions.length !== 1) throw new Error(`Expected exactly one version in the fable-launcher package in ${filePath}.`);
    matches.push(versions[0]);
  }
  if (matches.length !== 1) throw new Error(`Expected exactly one fable-launcher package in ${filePath}.`);
  lines[matches[0]] = lines[matches[0]].replace(
    /^(version\s*=\s*")[^"\r\n]+("\s*\r?\n?)$/,
    (_match, prefix, suffix) => `${prefix}${version}${suffix}`,
  );
  return lines.join("");
}

async function prepareVersionFiles(rootDirectory, version) {
  const files = [
    { path: resolve(rootDirectory, "package.json"), update: (text, path) => updateJsonStringFields(text, path, [{ path: ["version"], value: version }]) },
    { path: resolve(rootDirectory, "package-lock.json"), update: (text, path) => updateJsonStringFields(text, path, [
      { path: ["version"], value: version },
      { path: ["packages", "", "version"], value: version },
    ]) },
    { path: resolve(rootDirectory, "src-tauri/tauri.conf.json"), update: (text, path) => updateJsonStringFields(text, path, [{ path: ["version"], value: version }]) },
    { path: resolve(rootDirectory, "src-tauri/Cargo.toml"), update: (text, path) => updateCargoPackageVersion(text, path, version) },
    { path: resolve(rootDirectory, "src-tauri/Cargo.lock"), update: (text, path) => updateCargoLockVersion(text, path, version) },
  ];
  const prepared = [];
  for (const file of files) {
    const original = await readFile(file.path, "utf8");
    prepared.push({ path: file.path, original, updated: file.update(original, file.path) });
  }
  return prepared;
}

export async function checkAppVersionConsistency(rootDirectory = resolve(import.meta.dirname, "..")) {
  const { version } = await readAppVersion(rootDirectory);
  const prepared = await prepareVersionFiles(rootDirectory, version);
  const mismatches = prepared.filter((file) => file.original !== file.updated).map((file) => file.path);
  if (mismatches.length > 0) {
    throw new Error(`Version metadata is out of sync with appVersion.ts: ${mismatches.join(", ")}. Run npm run sync-version.`);
  }
  return { version };
}

export async function syncAppVersion(rootDirectory = resolve(import.meta.dirname, "..")) {
  const { version } = await readAppVersion(rootDirectory);
  const prepared = await prepareVersionFiles(rootDirectory, version);
  const changed = prepared.filter((file) => file.original !== file.updated);
  for (const file of changed) await writeFile(file.path, file.updated, "utf8");
  await checkAppVersionConsistency(rootDirectory);
  return { version, changedFiles: changed.map((file) => file.path) };
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    throw new Error("Usage: node scripts/sync-app-version.mjs [--check]");
  }
  if (args[0] === "--check") {
    const { version } = await checkAppVersionConsistency();
    console.info(`Fable Launcher ${version} metadata is synchronized.`);
    return;
  }
  const { version, changedFiles } = await syncAppVersion();
  if (changedFiles.length > 0) console.info(`Synchronized Fable Launcher ${version} in: ${changedFiles.join(", ")}`);
  else console.info(`Fable Launcher ${version} metadata is already synchronized.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  });
}
