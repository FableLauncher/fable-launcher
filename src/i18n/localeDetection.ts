// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { LanguageOption, LocalePreference, SupportedLocale } from "./types.ts";

export const SUPPORTED_LOCALES: SupportedLocale[] = ["en", "es", "de", "ru", "pt-BR"];

export const LANGUAGE_OPTIONS: LanguageOption[] = [
  { value: "en", label: "English" },
  { value: "es", label: "Español" },
  { value: "de", label: "Deutsch" },
  { value: "ru", label: "Русский" },
  { value: "pt-BR", label: "Português (Brasil)" },
];

export function normalizeLocalePreference(value: unknown): LocalePreference {
  return typeof value === "string" && SUPPORTED_LOCALES.includes(value as SupportedLocale)
    ? value as SupportedLocale
    : "en";
}

export const normalizeSavedLocale = normalizeLocalePreference;

export const resolveLocale = normalizeLocalePreference;
