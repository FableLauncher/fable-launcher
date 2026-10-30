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

const offlineAccount = (id, username) => ({
  id,
  username,
  uuid: `uuid-${id}`,
  accountType: "offline",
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