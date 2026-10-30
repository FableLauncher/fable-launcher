import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

function readConfigValue(sourceFile, key) {
  const declaration = sourceFile.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .find((item) => ts.isIdentifier(item.name) && item.name.text === "APP_VERSION");
  const initializer = declaration?.initializer;
  const configExpression = initializer && ts.isAsExpression(initializer) ? initializer.expression : initializer;

  if (!configExpression || !ts.isObjectLiteralExpression(configExpression)) {
    throw new Error("APP_VERSION must be an object literal in src/config/appVersion.ts.");
  }

  const property = configExpression.properties.find((item) =>
    ts.isPropertyAssignment(item)
    && ts.isIdentifier(item.name)
    && item.name.text === key,
  );

  if (!property || !ts.isPropertyAssignment(property)) {
    throw new Error(`APP_VERSION.${key} must be a literal value.`);
  }

  return property.initializer;
}

async function readAppVersion(configPath) {
  const source = await readFile(configPath, "utf8");
  const sourceFile = ts.createSourceFile(configPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const versionNode = readConfigValue(sourceFile, "version");
  const betaNode = readConfigValue(sourceFile, "beta");

  if (!ts.isStringLiteral(versionNode) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(versionNode.text)) {
    throw new Error("APP_VERSION.version must be a valid numeric application version.");
  }
  if (!ts.isBooleanLiteral(betaNode)) {
    throw new Error("APP_VERSION.beta must be the boolean literal true or false.");
  }

  return { version: versionNode.text };
}

function updateJsonVersion(content, filePath, update) {
  const document = JSON.parse(content);
  const original = JSON.stringify(document);
  if (update(document) === false) {
    throw new Error(`Unable to locate the application version field in ${filePath}.`);
  }
  if (JSON.stringify(document) === original) return content;
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const formatted = JSON.stringify(document, null, 2).replace(/\n/g, newline);
  return content.endsWith("\n") ? `${formatted}${newline}` : formatted;
}

function updateCargoPackageVersion(content, filePath, version) {
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const packageHeader = lines.findIndex((line) => /^\[package\]\r?\n?$/.test(line.trimEnd()));
  if (packageHeader === -1) throw new Error(`Unable to locate [package] in ${filePath}.`);

  let packageEnd = lines.findIndex((line, index) => index > packageHeader && /^\[/.test(line));
  if (packageEnd === -1) packageEnd = lines.length;
  const versionLines = [];
  for (let index = packageHeader + 1; index < packageEnd; index += 1) {
    if (/^version\s*=\s*"[^"]+"\s*(?:#.*)?\r?\n?$/.test(lines[index])) versionLines.push(index);
  }
  if (versionLines.length !== 1) throw new Error(`Expected exactly one [package].version in ${filePath}.`);

  const lineIndex = versionLines[0];
  lines[lineIndex] = lines[lineIndex].replace(/^version\s*=\s*"[^"]+"/, `version = "${version}"`);
  return lines.join("");
}

function updateCargoLockVersion(content, filePath, version) {
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const packageHeaders = lines
    .map((line, index) => /^\[\[package\]\]\r?\n?$/.test(line.trimEnd()) ? index : -1)
    .filter((index) => index !== -1);
  const matches = [];

  for (let position = 0; position < packageHeaders.length; position += 1) {
    const start = packageHeaders[position];
    const end = packageHeaders[position + 1] ?? lines.length;
    const nameLine = lines.findIndex((line, index) => index > start && index < end && /^name\s*=\s*"fable-launcher"\s*\r?\n?$/.test(line));
    if (nameLine === -1) continue;
    const versionLine = nameLine + 1;
    if (versionLine >= end || !/^version\s*=\s*"[^"]+"\s*\r?\n?$/.test(lines[versionLine])) {
      throw new Error(`Unable to locate the fable-launcher version in ${filePath}.`);
    }
    matches.push(versionLine);
  }

  if (matches.length !== 1) throw new Error(`Expected exactly one fable-launcher package in ${filePath}.`);
  lines[matches[0]] = lines[matches[0]].replace(/^version\s*=\s*"[^"]+"/, `version = "${version}"`);
  return lines.join("");
}

async function updateFile(filePath, update) {
  const original = await readFile(filePath, "utf8");
  const updated = update(original);
  if (updated === original) return false;
  await writeFile(filePath, updated, "utf8");
  return true;
}

export async function syncAppVersion(rootDirectory = resolve(import.meta.dirname, "..")) {
  const configPath = resolve(rootDirectory, "src/config/appVersion.ts");
  const { version } = await readAppVersion(configPath);
  const changedFiles = [];
  const jsonVersionUpdate = (document) => {
    if (typeof document.version !== "string") return false;
    document.version = version;
    return true;
  };

  const packageJsonPath = resolve(rootDirectory, "package.json");
  if (await updateFile(packageJsonPath, (content) => updateJsonVersion(content, packageJsonPath, jsonVersionUpdate))) {
    changedFiles.push("package.json");
  }

  const packageLockPath = resolve(rootDirectory, "package-lock.json");
  if (await updateFile(packageLockPath, (content) => updateJsonVersion(content, packageLockPath, (document) => {
    if (typeof document.version !== "string" || typeof document.packages?.[""]?.version !== "string") return false;
    document.version = version;
    document.packages[""].version = version;
    return true;
  }))) {
    changedFiles.push("package-lock.json");
  }

  const tauriConfigPath = resolve(rootDirectory, "src-tauri/tauri.conf.json");
  if (await updateFile(tauriConfigPath, (content) => updateJsonVersion(content, tauriConfigPath, jsonVersionUpdate))) {
    changedFiles.push("src-tauri/tauri.conf.json");
  }

  const cargoTomlPath = resolve(rootDirectory, "src-tauri/Cargo.toml");
  if (await updateFile(cargoTomlPath, (content) => updateCargoPackageVersion(content, cargoTomlPath, version))) {
    changedFiles.push("src-tauri/Cargo.toml");
  }

  const cargoLockPath = resolve(rootDirectory, "src-tauri/Cargo.lock");
  if (await updateFile(cargoLockPath, (content) => updateCargoLockVersion(content, cargoLockPath, version))) {
    changedFiles.push("src-tauri/Cargo.lock");
  }

  if (changedFiles.length > 0) {
    console.info(`Synchronized Fable Launcher ${version} in: ${changedFiles.join(", ")}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await syncAppVersion();
}
