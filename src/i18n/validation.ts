// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { SUPPORTED_LOCALES } from "./localeDetection.ts";

export const VALIDATION_NAMESPACES = [
  "common",
  "navigation",
  "settings",
  "instances",
  "content",
  "accounts",
  "downloads",
  "errors",
  "notifications",
] as const;

export type ValidationIssueCode =
  | "duplicate_key"
  | "empty_value"
  | "extra_key"
  | "interpolation_mismatch"
  | "invalid_locale"
  | "invalid_namespace"
  | "invalid_value"
  | "malformed_json"
  | "missing_key"
  | "namespace_parity"
  | "placeholder_value"
  | "plural_mismatch";

export interface ValidationIssue {
  code: ValidationIssueCode;
  locale: string;
  namespace?: string;
  key?: string;
  message: string;
}

export interface LocaleCatalogueValidationInput {
  locale: string;
  namespace: string;
  englishJson: string;
  translatedJson: string;
  requiredKeys?: string[];
}

export interface LocaleCatalogueValidationResult {
  locale: string;
  namespace: string;
  englishKeys: string[];
  translatedKeys: string[];
  translatedCount: number;
  untranslatedCount: number;
  invalidCount: number;
  issues: ValidationIssue[];
}

export interface NamespaceParityInput {
  expectedLocales: string[];
  expectedNamespaces: string[];
  localeNamespaces: Record<string, string[]>;
}

export interface NamespaceParityResult {
  issues: ValidationIssue[];
}

interface ParsedCatalogue {
  value?: unknown;
  duplicateKeys: string[];
  error?: unknown;
}

const PREPARATION_INCOMPLETE_CODES = new Set<ValidationIssueCode>(["empty_value", "placeholder_value"]);
const APPROVED_UNTRANSLATED_BRAND_KEYS = new Set([
  "settings:categories.Minecraft",
  "downloads:kinds.fabricApi",
]);
const PLURAL_CATEGORY_PATTERN = /_(zero|one|two|few|many|other)$/;

export function validateLocaleCatalogue(
  input: LocaleCatalogueValidationInput,
): LocaleCatalogueValidationResult {
  const issues: ValidationIssue[] = [];
  const { locale, namespace } = input;

  if (!SUPPORTED_LOCALES.includes(locale as (typeof SUPPORTED_LOCALES)[number])) {
    issues.push(makeIssue("invalid_locale", locale, namespace, undefined, `Unsupported locale "${locale}".`));
  }
  if (!VALIDATION_NAMESPACES.includes(namespace as (typeof VALIDATION_NAMESPACES)[number])) {
    issues.push(makeIssue("invalid_namespace", locale, namespace, undefined, `Unknown namespace "${namespace}".`));
  }

  const english = parseCatalogue(input.englishJson);
  const translated = parseCatalogue(input.translatedJson);
  for (const key of english.duplicateKeys) {
    issues.push(makeIssue("duplicate_key", locale, namespace, key, `Duplicate English key "${key}".`));
  }
  for (const key of translated.duplicateKeys) {
    issues.push(makeIssue("duplicate_key", locale, namespace, key, `Duplicate key "${key}".`));
  }
  if (english.error) {
    issues.push(makeIssue("malformed_json", locale, namespace, undefined, `English catalogue is invalid JSON: ${errorMessage(english.error)}`));
  }
  if (translated.error) {
    issues.push(makeIssue("malformed_json", locale, namespace, undefined, `Translated catalogue is invalid JSON: ${errorMessage(translated.error)}`));
  }

  const allEnglishValues = flattenCatalogue(english.value, locale, namespace, issues);
  const allTranslatedValues = flattenCatalogue(translated.value, locale, namespace, issues);
  const { englishValues, translatedValues, requiredKeys } = selectCatalogueKeys(
    allEnglishValues,
    allTranslatedValues,
    input.requiredKeys,
  );
  const englishKeys = [...new Set([...englishValues.keys(), ...requiredKeys])].sort();
  const translatedKeys = [...translatedValues.keys()].sort();
  const englishKeySet = new Set(englishKeys);
  const translatedKeySet = new Set(translatedKeys);
  const englishPluralForms = collectPluralForms(englishValues);

  for (const key of requiredKeys) {
    issues.push(makeIssue("missing_key", locale, namespace, key, `English source key "${key}" is missing.`));
  }
  for (const key of englishKeys) {
    if (requiredKeys.has(key) || pluralBase(key) !== undefined) continue;
    if (!translatedKeySet.has(key)) {
      issues.push(makeIssue("missing_key", locale, namespace, key, `Missing translation for "${key}".`));
    }
  }
  for (const key of translatedKeys) {
    if (pluralBase(key) !== undefined && englishPluralForms.has(pluralBase(key) ?? "")) continue;
    if (requiredKeys.size > 0) continue;
    if (!englishKeySet.has(key)) {
      issues.push(makeIssue("extra_key", locale, namespace, key, `Unexpected translation key "${key}".`));
    }
  }

  let translatedCount = 0;
  for (const key of englishKeys) {
    const englishValue = englishValues.get(key);
    const translatedValue = translatedValues.get(key);
    if (translatedValue === undefined) continue;

    if (translatedValue.trim().length === 0) {
      issues.push(makeIssue("empty_value", locale, namespace, key, `Translation for "${key}" is empty.`));
      continue;
    }
    const isApprovedBrandName = APPROVED_UNTRANSLATED_BRAND_KEYS.has(`${namespace}:${key}`);
    const isNativeLanguageName = namespace === "common" && key.startsWith("languageNames.");
    const sourceTemplate = englishValue ?? "";
    const isNonLinguisticTemplate = interpolationVariables(sourceTemplate).size > 0
      && !/[\p{L}\p{N}]/u.test(sourceTemplate.replace(/\{\{[^{}]+\}\}/g, ""));
    if (
      locale !== "en"
      && !isNativeLanguageName
      && !isApprovedBrandName
      && !isNonLinguisticTemplate
      && translatedValue.trim() === englishValue?.trim()
    ) {
      issues.push(makeIssue("placeholder_value", locale, namespace, key, `Translation for "${key}" is still the English source text.`));
      continue;
    }

    const englishVariables = interpolationVariables(englishValue ?? "");
    const translatedVariables = interpolationVariables(translatedValue);
    if (!sameSet(englishVariables, translatedVariables)) {
      issues.push(makeIssue(
        "interpolation_mismatch",
        locale,
        namespace,
        key,
        `Interpolation variables differ for "${key}" (expected ${formatSet(englishVariables)}, got ${formatSet(translatedVariables)}).`,
      ));
      continue;
    }

    translatedCount += 1;
  }

  for (const [key, translatedValue] of translatedValues) {
    const base = pluralBase(key);
    if (base === undefined || englishValues.has(key) || !englishPluralForms.has(base)) continue;
    const englishValue = englishValues.get(`${base}_other`) ?? englishValues.get(`${base}_one`);
    if (translatedValue.trim().length === 0) {
      issues.push(makeIssue("empty_value", locale, namespace, key, `Translation for "${key}" is empty.`));
      continue;
    }
    if (locale !== "en" && translatedValue.trim() === englishValue?.trim()) {
      issues.push(makeIssue("placeholder_value", locale, namespace, key, `Translation for "${key}" is still the English source text.`));
      continue;
    }
    if (!sameSet(interpolationVariables(englishValue ?? ""), interpolationVariables(translatedValue))) {
      issues.push(makeIssue(
        "interpolation_mismatch",
        locale,
        namespace,
        key,
        `Interpolation variables differ for "${key}".`,
      ));
    }
  }

  const pluralMismatches = comparePluralForms(locale, englishValues, translatedValues);
  for (const key of pluralMismatches) {
    issues.push(makeIssue("plural_mismatch", locale, namespace, key, `Plural forms differ for "${key}".`));
  }

  const distinctIssues = removeDuplicateIssues(issues);
  const invalidCount = distinctIssues.filter((issue) => !isPreparationIncomplete(issue)).length;
  return {
    locale,
    namespace,
    englishKeys,
    translatedKeys,
    translatedCount,
    untranslatedCount: Math.max(0, englishKeys.length - translatedCount),
    invalidCount,
    issues: distinctIssues,
  };
}

export function validateNamespaceParity(input: NamespaceParityInput): NamespaceParityResult {
  const issues: ValidationIssue[] = [];
  const expectedLocales = new Set(input.expectedLocales);
  const expectedNamespaces = new Set(input.expectedNamespaces);
  const discoveredLocales = Object.keys(input.localeNamespaces);

  for (const locale of discoveredLocales) {
    if (!SUPPORTED_LOCALES.includes(locale as (typeof SUPPORTED_LOCALES)[number])) {
      issues.push(makeIssue("invalid_locale", locale, undefined, undefined, `Unsupported locale directory "${locale}".`));
    }
  }

  for (const locale of input.expectedLocales) {
    const actualNamespaces = input.localeNamespaces[locale];
    if (actualNamespaces === undefined) {
      issues.push(makeIssue("namespace_parity", locale, undefined, undefined, `Missing locale directory "${locale}".`));
      continue;
    }

    const actualSet = new Set(actualNamespaces);
    for (const namespace of input.expectedNamespaces) {
      if (!actualSet.has(namespace)) {
        issues.push(makeIssue("namespace_parity", locale, namespace, undefined, `Missing namespace "${namespace}" in locale "${locale}".`));
      }
    }
    for (const namespace of actualSet) {
      if (!expectedNamespaces.has(namespace)) {
        issues.push(makeIssue("namespace_parity", locale, namespace, undefined, `Unexpected namespace "${namespace}" in locale "${locale}".`));
      }
    }
    if (actualSet.size !== actualNamespaces.length) {
      issues.push(makeIssue("namespace_parity", locale, undefined, undefined, `Duplicate namespace entry in locale "${locale}".`));
    }
  }

  for (const locale of expectedLocales) {
    if (!SUPPORTED_LOCALES.includes(locale as (typeof SUPPORTED_LOCALES)[number])) {
      issues.push(makeIssue("invalid_locale", locale, undefined, undefined, `Unsupported expected locale "${locale}".`));
    }
  }

  return { issues: removeDuplicateIssues(issues) };
}

function parseCatalogue(source: string): ParsedCatalogue {
  const duplicateKeys: string[] = [];
  try {
    scanDuplicateKeys(source, duplicateKeys);
    return { value: JSON.parse(source) as unknown, duplicateKeys };
  } catch (error) {
    return { duplicateKeys, error };
  }
}

function scanDuplicateKeys(source: string, duplicateKeys: string[]): void {
  let index = 0;

  const skipWhitespace = () => {
    while (/\s/.test(source[index] ?? "") && index < source.length) index += 1;
  };
  const readString = () => {
    const start = index;
    index += 1;
    while (index < source.length) {
      if (source[index] === "\\") {
        index += 2;
      } else if (source[index] === '"') {
        index += 1;
        return JSON.parse(source.slice(start, index)) as string;
      } else {
        index += 1;
      }
    }
    throw new SyntaxError("Unterminated string.");
  };

  const readValue = (path: string) => {
    skipWhitespace();
    const token = source[index];
    if (token === "{") {
      index += 1;
      skipWhitespace();
      const keys = new Set<string>();
      if (source[index] === "}") {
        index += 1;
        return;
      }
      while (index < source.length) {
        skipWhitespace();
        if (source[index] !== '"') throw new SyntaxError("Expected object key.");
        const key = readString();
        if (keys.has(key)) duplicateKeys.push(path ? `${path}.${key}` : key);
        keys.add(key);
        skipWhitespace();
        if (source[index] !== ":") throw new SyntaxError("Expected colon after object key.");
        index += 1;
        readValue(path ? `${path}.${key}` : key);
        skipWhitespace();
        if (source[index] === "}") {
          index += 1;
          return;
        }
        if (source[index] !== ",") throw new SyntaxError("Expected comma between object properties.");
        index += 1;
      }
      throw new SyntaxError("Unterminated object.");
    }
    if (token === "[") {
      index += 1;
      skipWhitespace();
      if (source[index] === "]") {
        index += 1;
        return;
      }
      let itemIndex = 0;
      while (index < source.length) {
        readValue(`${path}[${itemIndex}]`);
        itemIndex += 1;
        skipWhitespace();
        if (source[index] === "]") {
          index += 1;
          return;
        }
        if (source[index] !== ",") throw new SyntaxError("Expected comma between array items.");
        index += 1;
      }
      throw new SyntaxError("Unterminated array.");
    }
    if (token === '"') {
      readString();
      return;
    }
    const start = index;
    while (index < source.length && !/[\s,[\]{}]/.test(source[index] ?? "")) index += 1;
    if (start === index) throw new SyntaxError("Expected JSON value.");
  };

  readValue("");
  skipWhitespace();
  if (index !== source.length) throw new SyntaxError("Unexpected content after JSON value.");
}

function flattenCatalogue(
  value: unknown,
  locale: string,
  namespace: string,
  issues: ValidationIssue[],
): Map<string, string> {
  const flattened = new Map<string, string>();
  if (!isRecord(value)) {
    issues.push(makeIssue("invalid_value", locale, namespace, undefined, "Catalogue root must be a JSON object."));
    return flattened;
  }

  const visit = (item: unknown, path: string) => {
    if (typeof item === "string") {
      flattened.set(path, item);
      return;
    }
    if (isRecord(item)) {
      for (const [key, nested] of Object.entries(item)) visit(nested, path ? `${path}.${key}` : key);
      return;
    }
    issues.push(makeIssue("invalid_value", locale, namespace, path, `Translation value for "${path}" must be a string or nested object.`));
  };

  for (const [key, item] of Object.entries(value)) visit(item, key);
  return flattened;
}

function interpolationVariables(value: string): Set<string> {
  const variables = new Set<string>();
  const pattern = /\{\{\s*(?:-\s*)?([A-Za-z_$][\w$.-]*)(?:\s*,[^{}]*)?\s*\}\}/g;
  for (const match of value.matchAll(pattern)) {
    const name = match[1]?.replace(/\s+/g, "");
    if (name) variables.add(name);
  }
  return variables;
}

function comparePluralForms(locale: string, english: Map<string, string>, translated: Map<string, string>): string[] {
  const englishForms = collectPluralForms(english);
  const translatedForms = collectPluralForms(translated);
  const bases = new Set([...englishForms.keys(), ...translatedForms.keys()]);
  const mismatches: string[] = [];
  const englishCategories = new Set(new Intl.PluralRules("en").resolvedOptions().pluralCategories);
  const pluralLocale = SUPPORTED_LOCALES.includes(locale as (typeof SUPPORTED_LOCALES)[number]) ? locale : "en";
  const localeCategories = new Set(new Intl.PluralRules(pluralLocale).resolvedOptions().pluralCategories);

  for (const base of bases) {
    if (!sameSet(englishForms.get(base) ?? new Set(), englishCategories)
      || !sameSet(translatedForms.get(base) ?? new Set(), localeCategories)) {
      mismatches.push(base);
    }
  }
  return [...new Set(mismatches)].sort();
}

function collectPluralForms(values: Map<string, string>): Map<string, Set<string>> {
  const forms = new Map<string, Set<string>>();
  for (const key of values.keys()) {
    const base = pluralBase(key);
    if (base === undefined) continue;
    const category = key.slice(base.length + 1);
    const categories = forms.get(base) ?? new Set<string>();
    categories.add(category);
    forms.set(base, categories);
  }
  return forms;
}

function selectCatalogueKeys(
  english: Map<string, string>,
  translated: Map<string, string>,
  requiredKeyList: string[] | undefined,
): {
  englishValues: Map<string, string>;
  translatedValues: Map<string, string>;
  requiredKeys: Set<string>;
} {
  if (requiredKeyList === undefined) {
    return { englishValues: english, translatedValues: translated, requiredKeys: new Set() };
  }

  const requestedKeys = new Set(requiredKeyList);
  const pluralBases = new Set(
    requiredKeyList.map(pluralBase).filter((base): base is string => base !== undefined),
  );
  const isSelected = (key: string) => {
    const base = pluralBase(key);
    return requestedKeys.has(key) || (base !== undefined && pluralBases.has(base));
  };
  const selectedEnglish = new Map([...english].filter(([key]) => isSelected(key)));
  const selectedTranslated = new Map([...translated].filter(([key]) => isSelected(key)));
  const missingRequested = new Set([...requestedKeys].filter((key) => !selectedEnglish.has(key)));

  return {
    englishValues: selectedEnglish,
    translatedValues: selectedTranslated,
    requiredKeys: missingRequested,
  };
}

function pluralBase(key: string): string | undefined {
  const match = PLURAL_CATEGORY_PATTERN.exec(key);
  return match ? key.slice(0, -match[0].length) : undefined;
}

function makeIssue(
  code: ValidationIssueCode,
  locale: string,
  namespace: string | undefined,
  key: string | undefined,
  message: string,
): ValidationIssue {
  return { code, locale, ...(namespace === undefined ? {} : { namespace }), ...(key === undefined ? {} : { key }), message };
}

function removeDuplicateIssues(issues: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const identity = `${issue.code}\0${issue.locale}\0${issue.namespace ?? ""}\0${issue.key ?? ""}\0${issue.message}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function sameSet(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((item) => right.has(item));
}

function formatSet(values: Set<string>): string {
  return values.size ? [...values].sort().join(", ") : "none";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPreparationIncomplete(issue: ValidationIssue): boolean {
  return issue.locale !== "en" && PREPARATION_INCOMPLETE_CODES.has(issue.code);
}
