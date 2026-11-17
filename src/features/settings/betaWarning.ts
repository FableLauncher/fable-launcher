// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { APP_VERSION, getAppReleaseIdentifier } from "../../config/appVersion.ts";

export const BETA_WARNING_RELEASE = getAppReleaseIdentifier(APP_VERSION);
export const BETA_WARNING_STORAGE_KEY = `fable.beta-warning.dismissed.${BETA_WARNING_RELEASE}`;

export interface BetaWarningStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export function shouldShowBetaWarning(storage: BetaWarningStorage) {
  return storage.getItem(BETA_WARNING_STORAGE_KEY) !== "true";
}

export function dismissBetaWarning(storage: BetaWarningStorage) {
  storage.setItem(BETA_WARNING_STORAGE_KEY, "true");
}
