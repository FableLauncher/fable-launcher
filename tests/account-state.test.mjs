// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isUsableAccount } from "../src/features/accounts/validation.ts";
import {
  MAX_SAVED_PROFILES,
  canAddProfile,
  hasReachedProfileLimit,
} from "../src/features/accounts/profileLimit.ts";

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

test("saved profile limit allows removal but blocks new profiles at and above five", () => {
  assert.equal(MAX_SAVED_PROFILES, 5);
  assert.equal(canAddProfile(0), true);
  assert.equal(canAddProfile(4), true);
  assert.equal(canAddProfile(5), false);
  assert.equal(canAddProfile(13), false);
  assert.equal(hasReachedProfileLimit(5), true);
  assert.equal(hasReachedProfileLimit(13), true);
});

test("profile limit notification copy is present in every supported account locale", () => {
  for (const locale of ["en", "es", "de", "ru", "pt-BR"]) {
    const accountLocale = JSON.parse(readFileSync(new URL(`../src/i18n/locales/${locale}/accounts.json`, import.meta.url), "utf8"));
    assert.ok(accountLocale.accountLimit.notification);
  }
});

test("account add controls enforce the saved profile limit and retain excess-profile access", () => {
  const popover = readFileSync(new URL("../src/components/layout/AccountPopover.tsx", import.meta.url), "utf8");
  const addView = readFileSync(new URL("../src/components/layout/AddAccountView.tsx", import.meta.url), "utf8");
  const offlineDialog = readFileSync(new URL("../src/components/layout/OfflineProfileDialog.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.doesNotMatch(`${popover}\n${addView}\n${offlineDialog}`, /profileCount|[0-9]\/5 profiles/);
  assert.match(popover, /is-profile-limit/);
  assert.match(popover, /onProfileLimitReached/);
  assert.doesNotMatch(popover, / disabled=\{profileLimitReached/);
  assert.match(addView, /is-profile-limit/);
  assert.match(addView, /onProfileLimitReached/);
  assert.doesNotMatch(addView, / disabled=\{profileLimitReached/);
  assert.match(offlineDialog, /onProfileLimitReached/);
  assert.doesNotMatch(offlineDialog, /disabled=\{saving \|\| profileLimitReached\}/);
  assert.match(app, /profileLimitToastShownRef/);
  assert.match(app, /accountLimit\.notification/);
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
