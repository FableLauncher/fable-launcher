// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { Account } from "../../types/instance";

const offlineUsernamePattern = /^[A-Za-z0-9_]{3,16}$/;
const offlineUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const minecraftProfileIdPattern = /^[0-9a-f]{32}$/i;

export function isUsableAccount(account: Account | null | undefined): account is Account {
  if (!account || !account.id) return false;

  if (account.accountType === "offline") {
    return offlineUsernamePattern.test(account.username)
      && offlineUuidPattern.test(account.uuid)
      && account.id === account.uuid;
  }

  const profile = account.minecraftProfile;
  return account.id.length <= 128
    && !/[\u0000-\u001f\u007f]/.test(account.id)
    && !account.requiresReauthentication
    && Boolean(account.displayName.trim())
    && Boolean(profile)
    && minecraftProfileIdPattern.test(profile?.id ?? "")
    && offlineUsernamePattern.test(profile?.name ?? "");
}
