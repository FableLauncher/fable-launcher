// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { Account } from "../../types/instance";

const OFFLINE_SKIN_CACHE_KEY = "fable-offline-skin-sources-v1";
const MICROSOFT_AVATAR_CACHE_KEY = "fable-microsoft-avatar-sources-v1";

interface OfflineSkinCache {
  [normalizedUsername: string]: string | null;
}

interface MicrosoftAvatarCache {
  [accountProfileKey: string]: string | null;
}

function microsoftProfileKey(accountId: string, profileId: string): string {
  return `${accountId}:${profileId.toLowerCase()}`;
}

export function readCachedMicrosoftAvatarSource(
  accountId: string,
  profileId: string,
): { cached: boolean; source: string | null } {
  try {
    if (typeof localStorage === "undefined") return { cached: false, source: null };
    const cache = JSON.parse(localStorage.getItem(MICROSOFT_AVATAR_CACHE_KEY) ?? "{}") as MicrosoftAvatarCache;
    const key = microsoftProfileKey(accountId, profileId);
    return Object.prototype.hasOwnProperty.call(cache, key)
      ? { cached: true, source: cache[key] }
      : { cached: false, source: null };
  } catch (error) {
    console.warn("Unable to read the cached Microsoft Minecraft avatar.", error);
    return { cached: false, source: null };
  }
}

export function cacheMicrosoftAvatarSource(
  accountId: string,
  profileId: string,
  source: string | null,
): void {
  try {
    if (typeof localStorage === "undefined") return;
    const cache = JSON.parse(localStorage.getItem(MICROSOFT_AVATAR_CACHE_KEY) ?? "{}") as MicrosoftAvatarCache;
    cache[microsoftProfileKey(accountId, profileId)] = source;
    localStorage.setItem(MICROSOFT_AVATAR_CACHE_KEY, JSON.stringify(cache));
  } catch (error) {
    console.warn("Unable to persist the Microsoft Minecraft avatar cache.", error);
  }
}

export function readCachedOfflineSkinSource(username: string): { cached: boolean; source: string | null } {
  try {
    if (typeof localStorage === "undefined") return { cached: false, source: null };
    const cache = JSON.parse(localStorage.getItem(OFFLINE_SKIN_CACHE_KEY) ?? "{}") as OfflineSkinCache;
    const key = username.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(cache, key)
      ? { cached: true, source: cache[key] }
      : { cached: false, source: null };
  } catch (error) {
    console.warn("Unable to read cached offline Minecraft skins.", error);
    return { cached: false, source: null };
  }
}

export function cacheOfflineSkinSource(username: string, source: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const cache = JSON.parse(localStorage.getItem(OFFLINE_SKIN_CACHE_KEY) ?? "{}") as OfflineSkinCache;
    cache[username.trim().toLowerCase()] = source;
    localStorage.setItem(OFFLINE_SKIN_CACHE_KEY, JSON.stringify(cache));
  } catch (error) {
    console.warn("Unable to persist a resolved offline Minecraft skin.", error);
  }
}

export function getAccountAvatarSource(account: Account | null): string | null {
  if (account?.accountType === "microsoft") {
    const source = account.minecraftProfile?.avatarUrl?.trim();
    if (source) return source;
    if (account.minecraftProfile) {
      return readCachedMicrosoftAvatarSource(account.id, account.minecraftProfile.id).source;
    }
    return null;
  }
  if (account?.accountType === "offline") {
    return readCachedOfflineSkinSource(account.username).source;
  }
  return null;
}