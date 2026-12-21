// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const versionSource = readFileSync(new URL("../src-tauri/src/minecraft/version.rs", import.meta.url), "utf8");
const installerSource = readFileSync(new URL("../src-tauri/src/minecraft/installer.rs", import.meta.url), "utf8");
const lookupStart = versionSource.indexOf("async fn find_version(");
const lookupEnd = versionSource.indexOf("\npub(super) async fn load_metadata(", lookupStart);
const lookupSource = versionSource.slice(lookupStart, lookupEnd);
const installStart = installerSource.indexOf("pub async fn install_minecraft(");
const installEnd = installerSource.indexOf("\npub(crate) async fn verify_managed_installation(", installStart);
const installSource = installerSource.slice(installStart, installEnd);

test("Minecraft metadata lookup includes supported snapshot versions", () => {
  assert.notEqual(lookupStart, -1);
  assert.notEqual(lookupEnd, -1);
  assert.match(lookupSource, /get_versions\(app,\s*true\)/);
});

test("managed Minecraft metadata preflight failures are written to the instance stage log", () => {
  assert.notEqual(installStart, -1);
  assert.notEqual(installEnd, -1);
  assert.match(
    installSource,
    /report_install_stage\([\s\S]*?"Version metadata preflight",\s*"failed",[\s\S]*?version=\{\} reason=\{error\}/,
  );
});
