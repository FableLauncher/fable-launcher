// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const dialogSource = readFileSync(new URL("../src/components/instances/InstanceDialogs.tsx", import.meta.url), "utf8");
const loaderSource = readFileSync(new URL("../src-tauri/src/loaders.rs", import.meta.url), "utf8");
const commandSource = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

test("NeoForge selector uses backend compatibility metadata without changing other loader choices", () => {
  assert.match(dialogSource, /invoke<MinecraftVersion\[\]>\("get_loader_minecraft_versions", \{ loader, includeSnapshots, refresh: metadataRefresh > 0 \}\)/);
  assert.match(dialogSource, /const selectableVersions = versions;/);
  assert.match(dialogSource, /invoke<LoaderVersion\[\]>\("get_loader_versions", \{ minecraftVersion: version, loader, refresh: metadataRefresh > 0 \}\)/);
  assert.match(dialogSource, /const loaderOptions: Loader\[\] = \["vanilla", "fabric", "neoforge", "forge", "quilt"\]/);
});

test("NeoForge metadata errors fail closed and disable instance creation", () => {
  assert.match(dialogSource, /setVersions\(\[\]\);\s*setVersion\(""\);\s*setError\(null\);\s*Promise\.all/);
  assert.match(dialogSource, /\.catch\(\(reason: unknown\) => \{\s*if \(current\) \{\s*console\.error\("Unable to retrieve Minecraft version information\.", reason\);\s*setError\(\{ key: "createDialog\.errors\.retrieveVersions" \}\);\s*\}\s*\}\)/);
  assert.match(dialogSource, /const canCreate = [\s\S]*?Boolean\(version\)/);
  assert.match(dialogSource, /<Button type="submit"/);
  assert.match(dialogSource, /disabled=\{!canCreate\}/);
});

test("NeoForge backend selector and install validation use official version metadata", () => {
  assert.match(commandSource, /get_neoforge_minecraft_versions[\s\S]*?compatible_minecraft_version_ids/);
  assert.match(loaderSource, /pub async fn compatible_minecraft_version_ids/);
  assert.match(loaderSource, /let metadata: NeoForgeVersions =\s*cached_json\("neoforge-versions", NEOFORGE_VERSIONS, refresh, None\)\.await\?/);
  assert.match(loaderSource, /async fn neo_forge\([\s\S]*?refresh: bool,[\s\S]*?neoforge_versions_from_metadata\(minecraft_version, metadata\.versions\)/);
});
