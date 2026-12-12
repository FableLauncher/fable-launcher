// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { normalizeLocalePreference, SUPPORTED_LOCALES } from "./localeDetection.ts";
import { loadLocalePreference, saveLocalePreference } from "./localePersistence.ts";
import { NAMESPACES, localeResources } from "./locales.ts";
import type { LocalePreference } from "./types.ts";

export { i18n };

export async function initializeI18n(preference?: unknown): Promise<void> {
  const normalizedPreference = normalizeLocalePreference(preference ?? loadLocalePreference());
  saveLocalePreference(normalizedPreference);
  const language = normalizedPreference;
  if (i18n.isInitialized) {
    if (i18n.language !== language) await i18n.changeLanguage(language);
    synchronizeDocumentLanguage(language);
    return;
  }

  await i18n
    .use(initReactI18next)
    .init({
      resources: localeResources,
      lng: language,
      fallbackLng: "en",
      supportedLngs: SUPPORTED_LOCALES,
      load: "currentOnly",
      ns: NAMESPACES,
      defaultNS: "common",
      interpolation: { escapeValue: false },
      returnEmptyString: false,
    });
  synchronizeDocumentLanguage(language);
}

export async function changeApplicationLocale(preference: unknown): Promise<LocalePreference> {
  const normalizedPreference = saveLocalePreference(normalizeLocalePreference(preference));
  const language = normalizedPreference;
  await i18n.changeLanguage(language);
  synchronizeDocumentLanguage(language);
  return normalizedPreference;
}

function synchronizeDocumentLanguage(locale: LocalePreference): void {
  if (typeof document !== "undefined") document.documentElement.lang = locale;
}
