// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type SupportedLocale = "en" | "es" | "de" | "ru" | "pt-BR";
export type LocalePreference = SupportedLocale;

export interface LanguageOption {
  value: LocalePreference;
  label: string;
}

export interface StructuredError {
  code: string;
  params?: Record<string, string | number>;
}
