// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { createElement, type PropsWithChildren } from "react";
import { I18nextProvider } from "react-i18next";
import {
  LANGUAGE_OPTIONS,
  normalizeLocalePreference,
  SUPPORTED_LOCALES,
} from "./localeDetection.ts";
import { changeApplicationLocale, initializeI18n, i18n } from "./configuration.ts";
import { loadLocalePreference } from "./localePersistence.ts";
import type { LocalePreference } from "./types.ts";

export {
  changeApplicationLocale,
  initializeI18n,
  i18n,
  LANGUAGE_OPTIONS,
  normalizeLocalePreference,
  SUPPORTED_LOCALES,
};
export { STRUCTURED_ERROR_FALLBACK, translateStructuredError } from "./structuredErrors.ts";
export type { LanguageOption, LocalePreference, SupportedLocale, StructuredError } from "./types.ts";

export function ApplicationI18nProvider({ children }: PropsWithChildren) {
  return createElement(I18nextProvider, { i18n }, children);
}

export function getLocalePreference(): LocalePreference {
  return normalizeLocalePreference(loadLocalePreference());
}
