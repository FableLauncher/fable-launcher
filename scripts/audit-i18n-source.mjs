// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readCsv } from "./i18n-csv.mjs";
import { matchesSourcePath, normalizeSourcePath } from "./i18n-path.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDirectory, "..");

try {
  const args = parseArguments(process.argv.slice(2));
  const root = resolve(args.root ?? projectRoot);
  const inventoryPath = resolve(args.inventory ?? join(projectRoot, "scripts", "data", "phase-1-string-inventory.csv"));
  const inventory = await readCsv(inventoryPath);
  const englishCatalogues = await loadEnglishCatalogues(root);
  const { candidates, translationIssues, translationReferenceCount } = await scanSourceTree(
    join(root, "src"),
    root,
    englishCatalogues,
  );
  const htmlPath = join(root, "index.html");
  const html = await readOptionalFile(htmlPath);
  if (html !== undefined) candidates.push(...scanHtmlSource(html, relative(root, htmlPath).split(sep).join("/")));
  const report = classifyCandidates(candidates, inventory, args.batch);
  report.translationReferenceCount = translationReferenceCount;
  report.translationReferenceIssueCount = translationIssues.length;
  report.issues.push(...translationIssues);
  report.issueCount = report.issues.length;

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printSummary(report);
  }
  if (report.issues.length > 0) process.exitCode = 1;
} catch (error) {
  console.error(`Unable to audit localization sources: ${error instanceof Error ? error.message : String(error)}`);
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

async function loadEnglishCatalogues(root) {
  const localeDirectory = join(root, "src", "i18n", "locales", "en");
  let entries;
  try {
    entries = await readdir(localeDirectory, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
    throw error;
  }

  const catalogues = new Map();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const namespace = entry.name.slice(0, -".json".length);
    catalogues.set(namespace, JSON.parse(await readFile(join(localeDirectory, entry.name), "utf8")));
  }
  return catalogues;
}

async function scanSourceTree(sourceRoot, root, englishCatalogues) {
  const candidates = [];
  const translationIssues = [];
  let translationReferenceCount = 0;
  for (const file of await sourceFiles(sourceRoot)) {
    const source = await readFile(file, "utf8");
    const relativeFile = relative(root, file).split(sep).join("/");
    if (file.endsWith(".css")) {
      candidates.push(...scanCssSource(source, relativeFile));
    } else {
      const scriptKind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind);
      candidates.push(...scanSourceFile(sourceFile, relativeFile));
      if (englishCatalogues) {
        const references = scanTranslationReferences(sourceFile, relativeFile, englishCatalogues);
        translationReferenceCount += references.referenceCount;
        translationIssues.push(...references.issues);
      }
    }
  }
  return { candidates, translationIssues, translationReferenceCount };
}

function scanTranslationReferences(sourceFile, file, catalogues) {
  const calls = [];
  const collectCalls = (node) => {
    if (ts.isCallExpression(node) && isTranslationCall(node)) calls.push(node);
    ts.forEachChild(node, collectCalls);
  };
  collectCalls(sourceFile);

  const issues = [];
  let referenceCount = 0;
  for (const call of calls) {
    const keyArgument = call.arguments[0];
    if (!keyArgument || (!ts.isStringLiteral(keyArgument) && !ts.isNoSubstitutionTemplateLiteral(keyArgument))) {
      continue;
    }

    const rawKey = keyArgument.text;
    const namespaceSeparator = rawKey.indexOf(":");
    const explicitNamespace = namespaceSeparator < 0 ? undefined : rawKey.slice(0, namespaceSeparator);
    const key = namespaceSeparator < 0 ? rawKey : rawKey.slice(namespaceSeparator + 1);
    const options = call.arguments[1];
    const optionsNamespace = readObjectStringProperty(options, "ns");
    const binding = translationBindingForCall(call);
    if (!binding) continue;
    referenceCount += 1;
    const keyPrefix = readObjectStringProperty(options, "keyPrefix") ?? binding.keyPrefix;
    const namesToCheck = explicitNamespace
      ? [explicitNamespace]
      : optionsNamespace
        ? [optionsNamespace]
        : binding.namespaces;
    const prefixedKey = keyPrefix ? `${keyPrefix}.${key}` : key;
    const hasCount = hasObjectProperty(options, "count");
    const resolved = namesToCheck.some((namespace) => {
      const catalogue = catalogues.get(namespace);
      if (!catalogue) return false;
      if (getNestedTranslation(catalogue, prefixedKey) !== undefined) return true;
      return hasCount && hasPluralTranslation(catalogue, prefixedKey);
    });

    if (!resolved) {
      const location = sourceFile.getLineAndCharacterOfPosition(keyArgument.getStart(sourceFile));
      const actualNamespace = explicitNamespace ?? optionsNamespace ?? binding.namespaces.join(",");
      issues.push({
        file,
        line: location.line + 1,
        code: "unresolved_translation_reference",
        namespace: actualNamespace,
        key: prefixedKey,
        text: rawKey,
        message: `Translation key "${rawKey}" does not exist in the referenced English namespace.`,
      });
    }
  }

  return { referenceCount, issues };
}

function translationBindingForCall(call) {
  const localName = ts.isIdentifier(call.expression) ? call.expression.text : undefined;
  if (!localName) return { namespaces: ["common"], keyPrefix: undefined };

  for (let scope = call.parent; scope; scope = scope.parent) {
    if (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) continue;
    if (
      ts.isFunctionLike(scope)
      && scope.parameters.some((parameter) =>
        ts.isIdentifier(parameter.name) && parameter.name.text === localName,
      )
    ) {
      return undefined;
    }

    const bindings = [];
    const visitScope = (node) => {
      if (node !== scope && ts.isFunctionLike(node)) return;
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
        const initializer = node.initializer;
        if (
          ts.isCallExpression(initializer)
          && ts.isIdentifier(initializer.expression)
          && initializer.expression.text === "useTranslation"
        ) {
          const element = node.name.elements.find((candidate) => {
            const sourceName = candidate.propertyName ?? candidate.name;
            const bindingName = candidate.name;
            return (ts.isIdentifier(sourceName) || ts.isStringLiteral(sourceName))
              && sourceName.text === "t"
              && ts.isIdentifier(bindingName)
              && bindingName.text === localName;
          });
          if (element) {
            bindings.push({
              namespaces: namespacesFromHook(initializer),
              keyPrefix: readObjectStringProperty(initializer.arguments[1], "keyPrefix"),
            });
          }
        }
      }
      ts.forEachChild(node, visitScope);
    };
    visitScope(scope);
    if (bindings.length > 0) return bindings[0];
  }

  return { namespaces: ["common"], keyPrefix: undefined };
}

function namespacesFromHook(hookCall) {
  const namespaceArgument = hookCall.arguments[0];
  if (namespaceArgument && ts.isStringLiteral(namespaceArgument)) return [namespaceArgument.text];
  if (namespaceArgument && ts.isArrayLiteralExpression(namespaceArgument)) {
    const namespaces = namespaceArgument.elements
      .filter(ts.isStringLiteral)
      .map((item) => item.text);
    if (namespaces.length > 0) return namespaces;
  }
  return ["common"];
}

function isTranslationCall(node) {
  return (ts.isIdentifier(node.expression) && node.expression.text === "t")
    || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "t");
}

function readObjectStringProperty(node, property) {
  if (!node || !ts.isObjectLiteralExpression(node)) return undefined;
  const entry = node.properties.find((item) =>
    ts.isPropertyAssignment(item)
    && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name))
    && item.name.text === property,
  );
  return entry && ts.isPropertyAssignment(entry) && ts.isStringLiteral(entry.initializer)
    ? entry.initializer.text
    : undefined;
}

function hasObjectProperty(node, property) {
  return Boolean(node && ts.isObjectLiteralExpression(node) && node.properties.some((item) =>
    (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item))
    && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name))
    && item.name.text === property,
  ));
}

function getNestedTranslation(catalogue, key) {
  return key.split(".").reduce((value, part) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return value[part];
  }, catalogue);
}

function hasPluralTranslation(catalogue, key) {
  return ["zero", "one", "two", "few", "many", "other"]
    .some((category) => getNestedTranslation(catalogue, `${key}_${category}`) !== undefined);
}

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx|css)$/.test(entry.name) ? [path] : [];
  }));
  return nested.flat().sort();
}

async function readOptionalFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function scanSourceFile(sourceFile, file) {
  const candidates = [];
  const staticBindings = new Map();
  const textAttributes = new Set([
    "alt",
    "aria-description",
    "aria-label",
    "aria-placeholder",
    "aria-roledescription",
    "ariaLabel",
    "data-tooltip",
    "description",
    "emptyMessage",
    "errorMessage",
    "helperText",
    "label",
    "placeholder",
    "selectLabel",
    "subtitle",
    "title",
    "tooltip",
  ]);
  const textProperties = new Set([
    "actionLabel",
    "aria-label",
    "badgeLabel",
    "badge",
    "description",
    "emptyMessage",
    "error",
    "errorMessage",
    "helperText",
    "label",
    "message",
    "placeholder",
    "subtitle",
    "title",
    "tooltip",
  ]);
  const textSinks = new Set([
    "addNotification",
    "alert",
    "confirm",
    "createNotification",
    "notify",
    "setError",
    "setMessage",
    "setStatus",
    "setToast",
    "showToast",
    "toast",
  ]);

  const addCandidate = (node, kind, value) => {
    const text = normalizeText(value);
    if (!text || isTranslationKey(text)) return;
    const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    candidates.push({
      file,
      line: location.line + 1,
      kind,
      context: candidateContext(node, kind, sourceFile),
      text,
    });
  };

  const collectBindings = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const values = staticTexts(node.initializer, staticBindings);
      if (values.length > 0) staticBindings.set(node.name.text, values);
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sourceFile);

  const visit = (node) => {
    if (ts.isJsxText(node)) {
      addCandidate(node, "jsx-text", node.text);
      return;
    }

    if (ts.isJsxAttribute(node) && textAttributes.has(node.name.getText(sourceFile))) {
      for (const text of staticTexts(node.initializer, staticBindings)) {
        addCandidate(node, "jsx-attribute", text);
      }
      return;
    }

    if (ts.isJsxExpression(node) && node.expression && isJsxChildExpression(node)) {
      const texts = staticTexts(node.expression, staticBindings);
      for (const text of texts) {
        addCandidate(node, "jsx-expression", text);
      }
      if (texts.length === 0) ts.forEachChild(node, visit);
      return;
    }

    if (ts.isPropertyAssignment(node) && textProperties.has(propertyName(node.name))) {
      for (const text of staticTexts(node.initializer, staticBindings)) {
        addCandidate(node, "text-property", text);
      }
      return;
    }

    const sinkName = ts.isCallExpression(node) ? callName(node.expression) : "";
    if (
      ts.isCallExpression(node)
      && (textSinks.has(sinkName) || /^set[A-Z][A-Za-z0-9]*(?:Error|Message|Status)$/.test(sinkName))
    ) {
      for (const argument of node.arguments) {
        for (const text of staticTexts(argument, staticBindings)) {
          addCandidate(argument, "ui-message", text);
        }
      }
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return candidates;
}

function scanHtmlSource(source, file) {
  const candidates = [];
  const textAttributes = new Set([
    "alt",
    "aria-description",
    "aria-label",
    "aria-placeholder",
    "aria-roledescription",
    "placeholder",
    "title",
    "data-tooltip",
  ]);
  const sanitized = source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  const addCandidate = (offset, kind, context, value) => {
    const text = normalizeText(value);
    if (!text) return;
    const line = sanitized.slice(0, offset).split(/\r\n|\r|\n/).length;
    candidates.push({ file, line, kind, context, text });
  };

  for (const match of sanitized.matchAll(/<[^>]+>/g)) {
    const tag = match[0] ?? "";
    const tagOffset = match.index ?? 0;
    for (const attribute of tag.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const name = attribute[1] ?? "";
      if (!textAttributes.has(name.toLowerCase())) continue;
      const value = attribute[2] ?? attribute[3] ?? "";
      const valueOffset = tagOffset + (attribute.index ?? 0) + attribute[0].indexOf(value);
      addCandidate(valueOffset, "html-attribute", `attribute:${name.toLowerCase()}`, value);
    }
  }

  for (const match of sanitized.matchAll(/>([^<]+)</g)) {
    addCandidate(match.index ?? 0, "html-text", "html text", match[1] ?? "");
  }
  return candidates;
}

function scanCssSource(source, file) {
  const candidates = [];
  const uncommented = source.replace(/\/\*[\s\S]*?\*\//g, (comment) =>
    comment.replace(/[^\r\n]/g, " "),
  );
  const contentPattern = /\bcontent\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/g;
  for (const match of uncommented.matchAll(contentPattern)) {
    const text = normalizeText((match[1] ?? match[2] ?? "").replace(/\\(["'\\])/g, "$1"));
    if (!text) continue;
    const line = uncommented.slice(0, match.index ?? 0).split(/\r\n|\r|\n/).length;
    candidates.push({ file, line, kind: "css-content", context: "css content property", text });
  }
  return candidates;
}

function staticTexts(node, bindings) {
  if (!node) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    const value = node.head.text + node.templateSpans
      .map((span) => `{{${interpolationName(span.expression)}}}${span.literal.text}`)
      .join("");
    return [value];
  }
  if (ts.isIdentifier(node)) return bindings.get(node.text) ?? [];
  if (ts.isJsxExpression(node)) return node.expression ? staticTexts(node.expression, bindings) : [];
  if (ts.isCallExpression(node) && ["t", "i18n.t"].includes(callName(node.expression))) return [];
  if (ts.isConditionalExpression(node)) {
    return [
      ...staticTexts(node.whenTrue, bindings),
      ...staticTexts(node.whenFalse, bindings),
    ];
  }
  if (
    ts.isBinaryExpression(node)
    && [
      ts.SyntaxKind.PlusToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.QuestionQuestionToken,
    ].includes(node.operatorToken.kind)
  ) {
    const left = staticTexts(node.left, bindings);
    const right = staticTexts(node.right, bindings);
    return [...left, ...right];
  }
  return [];
}

function interpolationName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return "value";
}

function candidateContext(node, kind, sourceFile) {
  if (kind === "jsx-attribute" && ts.isJsxAttribute(node)) {
    return `attribute:${node.name.getText(sourceFile)}`;
  }
  if (kind === "text-property" && ts.isPropertyAssignment(node)) {
    return `property:${propertyName(node.name)}`;
  }
  if (kind === "ui-message") {
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (ts.isCallExpression(ancestor)) return `call:${callName(ancestor.expression)}`;
    }
  }
  if (kind === "jsx-text" || kind === "jsx-expression") {
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (ts.isJsxElement(ancestor)) return ancestor.openingElement.tagName.getText(sourceFile);
      if (ts.isJsxFragment(ancestor)) return "fragment";
    }
    return "jsx child";
  }
  return kind;
}

function isJsxChildExpression(node) {
  return ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent);
}

function propertyName(name) {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : "";
}

function callName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) {
    const owner = ts.isIdentifier(expression.expression) ? `${expression.expression.text}.` : "";
    return `${owner}${expression.name.text}`;
  }
  return "";
}

function classifyCandidates(candidates, inventoryRows, batch) {
  const issues = [];
  const availableBatches = new Set(inventoryRows.map((row) => row.feature_batch?.trim()).filter(Boolean));
  if (batch && !availableBatches.has(batch)) {
    throw new Error(`Unknown feature batch "${batch}".`);
  }
  const scopedCandidates = batch
    ? candidates.filter((candidate) => {
      const sourceRows = inventoryRows.filter((row) => rowMatchesFile(row, candidate.file));
      const exactRows = sourceRows.filter((row) => row.english_text === candidate.text);
      if (exactRows.length > 0) return exactRows.some((row) => row.feature_batch?.trim() === batch);
      return sourceRows.some((row) => row.feature_batch?.trim() === batch);
    })
    : candidates;

  for (const candidate of scopedCandidates) {
    const matches = inventoryRows.filter((row) =>
      (!batch || row.feature_batch?.trim() === batch)
      && rowMatchesFile(row, candidate.file)
      && row.english_text === candidate.text,
    );
    if (matches.length === 0) {
      issues.push({ ...candidate, code: "unclassified_source", message: "Source text is not present in the reviewed inventory." });
      continue;
    }

    const classification = (matches[0].classification ?? "").toLowerCase();
    if (classification === "application_ui" || classification === "interpolated_application_ui") {
      issues.push({ ...candidate, code: "untranslated_source", message: "Application-owned source text is not translated through i18next." });
    } else if (isExcludedClassification(classification) && !(matches[0].reason ?? "").trim()) {
      issues.push({ ...candidate, code: "invalid_exclusion", message: "Excluded source text must include an explanation." });
    } else if (!isExcludedClassification(classification)) {
      issues.push({ ...candidate, code: "unclassified_source", message: "Inventory row must classify this source text." });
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

function rowMatchesFile(row, file) {
  return (row.source_file ?? "").split(";").some((path) =>
    matchesSourcePath(normalizeSourcePath(path), file),
  );
}

function printSummary(report) {
  const issueCounts = new Map();
  for (const issue of report.issues) {
    issueCounts.set(issue.code, (issueCounts.get(issue.code) ?? 0) + 1);
  }
  const summary = issueCounts.size
    ? [...issueCounts].map(([code, count]) => `${code}: ${count}`).join(", ")
    : "no source coverage issues";
  console.log(
    `Localization source audit: ${report.candidateCount} visible-text candidate(s), ` +
    `${report.translationReferenceCount} static translation reference(s); ${summary}.`,
  );
}

function isExcludedClassification(classification) {
  return [
    "excluded",
    "external",
    "external_data",
    "machine_identifier",
    "technical_diagnostic",
    "user_data",
  ].includes(classification);
}

function normalizeText(value) {
  return value.replace(/\s+/g, " ").trim();
}

function isTranslationKey(value) {
  return /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/.test(value)
    || /^[A-Za-z][A-Za-z0-9_-]*:[A-Za-z][A-Za-z0-9_.-]*$/.test(value);
}

