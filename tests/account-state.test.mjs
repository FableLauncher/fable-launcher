import assert from "node:assert/strict";
import test from "node:test";
import { isUsableAccount } from "../src/features/accounts/validation.ts";

const validOffline = {
  id: "5627dd98-e6be-3c21-b8a8-e92344183641",
  username: "Steve",
  uuid: "5627dd98-e6be-3c21-b8a8-e92344183641",
  accountType: "offline",
};

const validMicrosoft = {
  id: "microsoft-account-id",
  accountType: "microsoft",
  displayName: "Player",
  minecraftProfile: {
    id: "0123456789abcdef0123456789abcdef",
    name: "Player",
    avatarUrl: null,
  },
  requiresReauthentication: false,
  microsoftExpiresAt: 0,
  minecraftExpiresAt: 0,
};

test("accepts persisted offline profiles that meet Minecraft identity rules", () => {
  assert.equal(isUsableAccount(validOffline), true);
});

test("rejects stale or malformed offline profiles", () => {
  assert.equal(isUsableAccount({ ...validOffline, username: "invalid name" }), false);
  assert.equal(isUsableAccount({ ...validOffline, uuid: "" }), false);
  assert.equal(isUsableAccount({ ...validOffline, id: "another-id" }), false);
});

test("accepts Microsoft accounts only when a verified Minecraft profile is present", () => {
  assert.equal(isUsableAccount(validMicrosoft), true);
  assert.equal(isUsableAccount({ ...validMicrosoft, minecraftProfile: null }), false);
  assert.equal(isUsableAccount({ ...validMicrosoft, requiresReauthentication: true }), false);
  assert.equal(isUsableAccount({
    ...validMicrosoft,
    minecraftProfile: { ...validMicrosoft.minecraftProfile, id: "not-a-profile-id" },
  }), false);
});

test("rejects missing accounts", () => {
  assert.equal(isUsableAccount(null), false);
  assert.equal(isUsableAccount(undefined), false);
});
