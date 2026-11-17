// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isUsableAccount } from "../src/features/accounts/validation.ts";

const offlineSource = readFileSync(new URL("../src-tauri/src/offline.rs", import.meta.url), "utf8");
const authSource = readFileSync(new URL("../src-tauri/src/auth.rs", import.meta.url), "utf8");
const skinServiceSource = readFileSync(new URL("../src-tauri/src/skins.rs", import.meta.url), "utf8");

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

test("offline account creation and updates initialize skins only after account persistence", () => {
  const createStart = offlineSource.indexOf("pub async fn save_offline_profile");
  const updateStart = offlineSource.indexOf("pub async fn update_offline_profile");
  const create = offlineSource.slice(createStart, updateStart);
  const update = offlineSource.slice(updateStart, offlineSource.indexOf("#[cfg(test)]", updateStart));
  const initializeCall = "initialize_offline_profile_skin(";

  assert.ok(create.indexOf("create_profile(&username)?") < create.indexOf("write_account_state(&app, &state)?"));
  assert.ok(create.indexOf("write_account_state(&app, &state)?") < create.indexOf(initializeCall));
  assert.ok(update.indexOf("write_account_state(&app, &state)?") < update.indexOf("ensure_offline_skin_assignment(&app, &selected.id)"));
  assert.ok(update.indexOf("write_account_state(&app, &state)?") < update.indexOf("ensure_offline_skin_assignment(&app, &profile.id)"));
});

test("startup and account activation restore offline skin assignments without changing Microsoft handling", () => {
  const loadStart = authSource.indexOf("pub async fn get_account_state");
  const selectStart = authSource.indexOf("pub async fn select_account", loadStart);
  const removeStart = authSource.indexOf("pub async fn remove_account", selectStart);
  const load = authSource.slice(loadStart, selectStart);
  const select = authSource.slice(selectStart, removeStart);
  const ensureStart = skinServiceSource.indexOf("pub(crate) fn ensure_offline_skin_assignment");
  const ensureEnd = skinServiceSource.indexOf("\n}", ensureStart);
  const ensure = skinServiceSource.slice(ensureStart, ensureEnd);

  assert.ok(load.indexOf("write_account_state(&app, &state)?") < load.indexOf("ensure_offline_skin_assignment(&app, active_account_id)"));
  assert.ok(select.indexOf("write_account_state(&app, &state)?") < select.indexOf("ensure_offline_skin_assignment(&app, &account_id)"));
  assert.match(ensure, /and_then\(crate::auth::Account::offline_profile\)/);
  assert.match(ensure, /if !is_offline[\s\S]*return Ok\(\(\)\)/);
});
