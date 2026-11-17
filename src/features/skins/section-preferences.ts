// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export const SAVED_SKINS_EXPANDED_KEY = "fable-saved-skins-expanded";
export const DEFAULT_SKINS_EXPANDED_KEY = "fable-default-skins-expanded";

export function parseExpandedPreference(value: string | null): boolean {
  return value !== "false";
}

export function readExpandedPreference(
  key: string,
  storage?: Pick<Storage, "getItem">,
): boolean {
  try {
    return parseExpandedPreference((storage ?? window.localStorage).getItem(key));
  } catch {
    return true;
  }
}

export function writeExpandedPreference(
  key: string,
  expanded: boolean,
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    (storage ?? window.localStorage).setItem(key, String(expanded));
  } catch {
    // Keep section toggles usable when browser storage is unavailable.
  }
}