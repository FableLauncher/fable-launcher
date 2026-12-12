// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { normalizeLocalePreference } from "./localeDetection.ts";
import type { LocalePreference } from "./types.ts";

export const LOCALE_PREFERENCE_STORAGE_KEY = "fable.localePreference";
let inMemoryLocalePreference: LocalePreference = "en";
let localePreferenceInitialized = false;

export function loadLocalePreference(): LocalePreference {
  try {
    if (localePreferenceInitialized) return inMemoryLocalePreference;
    if (typeof window === "undefined") return inMemoryLocalePreference;
    const storedPreference = window.localStorage.getItem(LOCALE_PREFERENCE_STORAGE_KEY);
    if (storedPreference === null) return inMemoryLocalePreference;
    inMemoryLocalePreference = normalizeLocalePreference(storedPreference);
    localePreferenceInitialized = true;
    if (storedPreference !== inMemoryLocalePreference) {
      window.localStorage.setItem(LOCALE_PREFERENCE_STORAGE_KEY, inMemoryLocalePreference);
    }
    return inMemoryLocalePreference;
  } catch {
    return inMemoryLocalePreference;
  }
}

export function saveLocalePreference(preference: unknown): LocalePreference {
  const normalizedPreference = normalizeLocalePreference(preference);
  inMemoryLocalePreference = normalizedPreference;
  localePreferenceInitialized = true;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LOCALE_PREFERENCE_STORAGE_KEY, normalizedPreference);
    }
  } catch {
    // The in-memory preference remains usable when browser storage is unavailable.
  }
  return normalizedPreference;
}
