// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { APP_VERSION, getAppReleaseIdentifier } from "../../config/appVersion.ts";

export const BETA_WARNING_RELEASE = getAppReleaseIdentifier(APP_VERSION);
export const BETA_WARNING_STORAGE_PREFIX = "fable.beta-warning.dismissed.";
export const BETA_WARNING_STORAGE_KEY = `${BETA_WARNING_STORAGE_PREFIX}${BETA_WARNING_RELEASE}`;

export interface BetaWarningStorage {
  length: number;
  key: (index: number) => string | null;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export function shouldRenderBetaWarning(
  isReady: boolean,
  bootstrapShouldShow: boolean,
  dismissedLocally: boolean,
) {
  return isReady && bootstrapShouldShow && !dismissedLocally;
}

export async function dismissBetaWarningAfterAcknowledgement(
  acknowledge: () => Promise<unknown>,
  dismiss: () => void,
) {
  await acknowledge();
  dismiss();
}

export function hasLegacyBetaWarningDismissal(storage: BetaWarningStorage) {
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(BETA_WARNING_STORAGE_PREFIX) && storage.getItem(key) === "true") {
      return true;
    }
  }
  return false;
}

export function dismissBetaWarning(storage: BetaWarningStorage) {
  storage.setItem(BETA_WARNING_STORAGE_KEY, "true");
}
