// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { getSkinImageErrorFallback } from "../src/features/skins/image.ts";
import {
  cacheMicrosoftAvatarSource,
  cacheOfflineSkinSource,
  getAccountAvatarSource,
  readCachedMicrosoftAvatarSource,
  readCachedOfflineSkinSource,
} from "../src/features/accounts/avatar.ts";
import { getAppliedOfflineSkinAvatar, getSelectedSkinThumbnail } from "../src/features/skins/model.ts";

const offlineAccount = (id, username) => ({
  id,
  username,
  uuid: `uuid-${id}`,
  accountType: "offline",
});

const defaultSkins = [
  { id: "default-a", name: "Default A", model: "classic", textureUrl: "default-a-texture" },
  { id: "default-b", name: "Default B", model: "classic", textureUrl: "default-b-texture" },
];

function offlineLibrary({ selectedSkinId, selectedDefaultSkinId, activeOfflineSkinId, activeOfflineDefaultSkinId }) {
  return {
    skins: [
      { id: "skin-a", name: "Skin A", model: "classic", importedAt: 1, thumbnailDataUrl: "skin-a-head" },
      { id: "skin-b", name: "Skin B", model: "slim", importedAt: 2, thumbnailDataUrl: "skin-b-head" },
    ],
    selectedSkinId,
    selectedDefaultSkinId,
    activeOfflineSkinId,
    activeOfflineDefaultSkinId,
  };
}

function appliedOfflineAvatar(state) {
  return getAppliedOfflineSkinAvatar(offlineLibrary(state), defaultSkins);
}

test("previewing saved or default skins keeps the profile avatar on the applied skin", () => {
  const savedPreviewLibrary = offlineLibrary({
    selectedSkinId: "skin-b",
    selectedDefaultSkinId: null,
    activeOfflineSkinId: "skin-a",
    activeOfflineDefaultSkinId: null,
  });
  assert.equal(getSelectedSkinThumbnail(savedPreviewLibrary), "skin-b-head");
  assert.deepEqual(getAppliedOfflineSkinAvatar(savedPreviewLibrary, defaultSkins), {
    source: "skin-a-head",
    isHeadThumbnail: true,
  });
  assert.deepEqual(appliedOfflineAvatar({
    selectedSkinId: null,
    selectedDefaultSkinId: "default-b",
    activeOfflineSkinId: "skin-a",
    activeOfflineDefaultSkinId: null,
  }), { source: "skin-a-head", isHeadThumbnail: true });
});

test("successful application changes the profile avatar to the newly active skin", () => {
  assert.deepEqual(appliedOfflineAvatar({
    selectedSkinId: "skin-b",
    selectedDefaultSkinId: null,
    activeOfflineSkinId: "skin-b",
    activeOfflineDefaultSkinId: null,
  }), { source: "skin-b-head", isHeadThumbnail: true });
});

test("failed application preserves the previous applied skin avatar", () => {
  assert.deepEqual(appliedOfflineAvatar({
    selectedSkinId: "skin-b",
    selectedDefaultSkinId: null,
    activeOfflineSkinId: "skin-a",
    activeOfflineDefaultSkinId: null,
  }), { source: "skin-a-head", isHeadThumbnail: true });
});

test("account switching and persisted state restore each offline profile avatar", () => {
  const firstAccountState = {
    selectedSkinId: "skin-b",
    selectedDefaultSkinId: null,
    activeOfflineSkinId: "skin-a",
    activeOfflineDefaultSkinId: null,
  };
  const secondAccountState = {
    selectedSkinId: null,
    selectedDefaultSkinId: "default-a",
    activeOfflineSkinId: null,
    activeOfflineDefaultSkinId: "default-a",
  };

  assert.deepEqual(appliedOfflineAvatar(firstAccountState), { source: "skin-a-head", isHeadThumbnail: true });
  assert.deepEqual(appliedOfflineAvatar(secondAccountState), { source: "default-a-texture", isHeadThumbnail: false });
  assert.deepEqual(appliedOfflineAvatar(firstAccountState), { source: "skin-a-head", isHeadThumbnail: true });
});

test("offline accounts use a cached resolved skin source when available", () => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  cacheOfflineSkinSource("PlayerOne", "https://textures.minecraft.net/texture/skin");
  assert.equal(getAccountAvatarSource(offlineAccount("one", "PlayerOne")), "https://textures.minecraft.net/texture/skin");
  assert.deepEqual(readCachedOfflineSkinSource("playerone"), {
    cached: true,
    source: "https://textures.minecraft.net/texture/skin",
  });
});

test("offline accounts cache profiles without a skin to avoid repeated lookups", () => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  cacheOfflineSkinSource("NoSkinPlayer", null);
  assert.deepEqual(readCachedOfflineSkinSource("noskinplayer"), { cached: true, source: null });
  assert.equal(getAccountAvatarSource(offlineAccount("two", "NoSkinPlayer")), null);
});

test("Microsoft profiles with a skin texture expose it as the avatar source", () => {
  assert.equal(getAccountAvatarSource({
    id: "microsoft-one",
    accountType: "microsoft",
    displayName: "Player",
    minecraftProfile: {
      id: "0123456789abcdef0123456789abcdef",
      name: "Player",
      avatarUrl: " https://textures.minecraft.net/texture/skin ",
    },
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  }), "https://textures.minecraft.net/texture/skin");
});

test("Microsoft profiles without a stored skin URL use their cached account-scoped head thumbnail", () => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const account = {
    id: "microsoft-one",
    accountType: "microsoft",
    displayName: "Player",
    minecraftProfile: { id: "uuid-one", name: "Player", avatarUrl: null },
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  };
  const thumbnail = "data:image/png;base64,head-thumbnail";

  cacheMicrosoftAvatarSource(account.id, account.minecraftProfile.id, thumbnail);

  assert.equal(getAccountAvatarSource(account), thumbnail);
  assert.deepEqual(readCachedMicrosoftAvatarSource(account.id, account.minecraftProfile.id), {
    cached: true,
    source: thumbnail,
  });
  assert.equal(
    getAccountAvatarSource({ ...account, id: "microsoft-two", minecraftProfile: { ...account.minecraftProfile, id: "uuid-two" } }),
    null,
    "another Microsoft account must not reuse this account's avatar",
  );
});

test("missing Microsoft avatars use the local default avatar", () => {
  assert.equal(getAccountAvatarSource({
    id: "microsoft-one",
    accountType: "microsoft",
    displayName: "Player",
    minecraftProfile: null,
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  }), null);
});

test("Microsoft profiles without an available skin texture safely use the avatar fallback", () => {
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
  };
  assert.equal(getAccountAvatarSource({
    id: "microsoft-one",
    accountType: "microsoft",
    displayName: "Player",
    minecraftProfile: { id: "uuid", name: "Player", avatarUrl: null },
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  }), null);
});

test("failed cached avatar images retry their original URL, then fall back instead of showing a broken image", () => {
  const originalSource = "https://textures.minecraft.net/texture/skin";
  assert.deepEqual(getSkinImageErrorFallback(originalSource, {
    url: "blob:cached-skin",
    cached: true,
  }), {
    displaySource: { url: originalSource, cached: false },
    failed: false,
  });
  assert.deepEqual(getSkinImageErrorFallback(originalSource, {
    url: originalSource,
    cached: false,
  }), {
    displaySource: null,
    failed: true,
  });
});

test("switching between Microsoft and offline accounts selects each account's own avatar", () => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const microsoft = {
    id: "microsoft-one",
    accountType: "microsoft",
    displayName: "Microsoft Player",
    minecraftProfile: { id: "0123456789abcdef0123456789abcdef", name: "Player", avatarUrl: null },
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  };
  const offline = offlineAccount("offline-one", "OfflinePlayer");
  cacheMicrosoftAvatarSource(microsoft.id, microsoft.minecraftProfile.id, "data:image/png;base64,microsoft");
  cacheOfflineSkinSource(offline.username, "https://textures.minecraft.net/texture/offline");

  assert.equal(getAccountAvatarSource(microsoft), "data:image/png;base64,microsoft");
  assert.equal(getAccountAvatarSource(offline), "https://textures.minecraft.net/texture/offline");
});