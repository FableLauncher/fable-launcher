// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { invoke } from "@tauri-apps/api/core";

export const OFFLINE_USERNAME_ERROR_CODES = {
  EMPTY_USERNAME: "EMPTY_USERNAME",
  USERNAME_TOO_SHORT: "USERNAME_TOO_SHORT",
  USERNAME_TOO_LONG: "USERNAME_TOO_LONG",
  INVALID_USERNAME_CHARACTERS: "INVALID_USERNAME_CHARACTERS",
  USERNAME_REQUIRES_ALPHANUMERIC: "USERNAME_REQUIRES_ALPHANUMERIC",
  INAPPROPRIATE_USERNAME: "INAPPROPRIATE_USERNAME",
  RESERVED_USERNAME: "RESERVED_USERNAME",
  DUPLICATE_USERNAME: "DUPLICATE_USERNAME",
  PROFILE_LIMIT_REACHED: "PROFILE_LIMIT_REACHED",
  VALIDATION_UNAVAILABLE: "VALIDATION_UNAVAILABLE",
} as const;

export type OfflineUsernameErrorCode =
  (typeof OFFLINE_USERNAME_ERROR_CODES)[keyof typeof OFFLINE_USERNAME_ERROR_CODES];

const errorMessageKeys: Record<string, string> = {
  EMPTY_USERNAME: "offlineProfile.usernameEmpty",
  USERNAME_TOO_SHORT: "offlineProfile.usernameTooShort",
  USERNAME_TOO_LONG: "offlineProfile.usernameTooLong",
  INVALID_USERNAME_CHARACTERS: "offlineProfile.usernameInvalidCharacters",
  USERNAME_REQUIRES_ALPHANUMERIC: "offlineProfile.usernameRequiresAlphanumeric",
  INAPPROPRIATE_USERNAME: "offlineProfile.usernameInappropriate",
  RESERVED_USERNAME: "offlineProfile.usernameReserved",
  DUPLICATE_USERNAME: "offlineProfile.usernameDuplicate",
  PROFILE_LIMIT_REACHED: "accountLimit.notification",
  VALIDATION_UNAVAILABLE: "offlineProfile.usernameValidationUnavailable",
  SAVE_FAILED: "offlineProfile.saveFailed",
};

export async function validateOfflineUsername(
  username: string,
  accountId: string | null,
): Promise<string | null> {
  return invoke<string | null>("validate_offline_username", { username, accountId });
}

export function getOfflineUsernameErrorCode(value: unknown): string | null {
  const message = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  return Object.prototype.hasOwnProperty.call(errorMessageKeys, message) && message !== "SAVE_FAILED"
    ? message
    : null;
}

export function getOfflineUsernameErrorMessage(
  value: unknown,
  translate: (key: string) => string,
): string {
  const message = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  const key = errorMessageKeys[message] ?? errorMessageKeys.VALIDATION_UNAVAILABLE;
  return translate(key);
}
