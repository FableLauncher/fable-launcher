// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isUsableAccount } from "../src/features/accounts/validation.ts";
import {
  OFFLINE_USERNAME_BLOCKED_TERMS,
  OFFLINE_USERNAME_FORMAT_ERROR,
  OFFLINE_USERNAME_MODERATION_ERROR,
  isBlockedOfflineUsername,
  validateOfflineUsername,
} from "../src/features/accounts/offlineUsernameModeration.ts";

const rustSource = readFileSync(new URL("../src-tauri/src/offline.rs", import.meta.url), "utf8");
const dialogSource = readFileSync(new URL("../src/components/layout/OfflineProfileDialog.tsx", import.meta.url), "utf8");

test("offline usernames accept exactly Minecraft's minimum and maximum lengths", () => {
  assert.equal(validateOfflineUsername("Ab1"), null);
  assert.equal(validateOfflineUsername("Abcdefghijklmnop"), null);
  assert.equal(validateOfflineUsername("ab"), OFFLINE_USERNAME_FORMAT_ERROR);
  assert.equal(validateOfflineUsername("abcdefghijklmnopq"), OFFLINE_USERNAME_FORMAT_ERROR);
});

test("offline username format rejects whitespace, punctuation, controls, and Unicode lookalikes", () => {
  for (const username of ["bad name", "name-", "name!", "name\n", "plаyer", "na\u0000me"]) {
    assert.equal(validateOfflineUsername(username), OFFLINE_USERNAME_FORMAT_ERROR, username);
  }
});

test("offline moderation detects case, underscore separators, and common digit substitutions", () => {
  for (const username of ["Fuck", "sHiT", "f_u_c_k", "f_u_c_k_you", "fuck_you", "sh1t", "b1tch"]) {
    assert.equal(isBlockedOfflineUsername(username), true, username);
    assert.equal(validateOfflineUsername(username), OFFLINE_USERNAME_MODERATION_ERROR);
  }
});

test("moderation avoids false positives for blocked terms inside unrelated words", () => {
  for (const username of ["Classic", "Assistant", "Scunthorpe"]) {
    assert.equal(validateOfflineUsername(username), null, username);
  }
});

test("frontend and Rust backend consume the same documented blocked-term source", () => {
  const sharedTermsPath = "../../src/features/accounts/offline-username-blocklist.json";
  assert.ok(rustSource.includes(`include_str!("${sharedTermsPath}")`));
  assert.deepEqual(OFFLINE_USERNAME_BLOCKED_TERMS, JSON.parse(readFileSync(
    new URL("../src/features/accounts/offline-username-blocklist.json", import.meta.url),
    "utf8",
  )));
  assert.match(rustSource, /pub fn validate_new_username\(username: &str\)/);
  assert.match(rustSource, /pub fn create_profile\(username: &str\)[\s\S]*?validate_new_username\(username\)\?/);
  assert.match(rustSource, /let profile = create_profile\(&username\)\?/);
  assert.match(dialogSource, /validateOfflineUsername\(username\)/);
  assert.match(dialogSource, /await onSave\(username, profile\)/);
});

test("Microsoft profile names are not subject to the offline profanity policy", () => {
  const microsoft = {
    id: "microsoft-account-id",
    accountType: "microsoft",
    displayName: "Player",
    minecraftProfile: {
      id: "0123456789abcdef0123456789abcdef",
      name: "Fuck",
      avatarUrl: null,
    },
    requiresReauthentication: false,
    microsoftExpiresAt: 0,
    minecraftExpiresAt: 0,
  };
  assert.equal(isBlockedOfflineUsername(microsoft.minecraftProfile.name), true);
  assert.equal(isUsableAccount(microsoft), true);
});

test("replacing a blocked legacy profile is explicit and preserves the original account", () => {
  assert.match(rustSource, /if is_blocked_username\(&existing_profile\.username\) \{[\s\S]*?state\.add_offline\(profile\)[\s\S]*?write_account_state/);
  assert.match(dialogSource, /This saved offline profile name does not meet the current policy/);
  assert.match(dialogSource, /the existing profile remains saved/);
  assert.match(dialogSource, /Worlds and instance data are not changed/);
});
