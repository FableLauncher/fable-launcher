// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const dialogSource = readFileSync(new URL("../src/components/instances/InstanceDialogs.tsx", import.meta.url), "utf8");
const detailSource = readFileSync(new URL("../src/pages/InstanceDetail.tsx", import.meta.url), "utf8");
const cardSource = readFileSync(new URL("../src/components/instances/InstanceCard.tsx", import.meta.url), "utf8");
const appCssSource = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
const loaderSource = readFileSync(new URL("../src-tauri/src/loaders.rs", import.meta.url), "utf8");
const commandSource = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

test("NeoForge selector uses backend compatibility metadata without changing other loader choices", () => {
  assert.match(dialogSource, /invoke<MinecraftVersion\[\]>\("get_loader_minecraft_versions", \{ loader, includeSnapshots, refresh: forceRefresh \}\)/);
  assert.match(dialogSource, /const selectableVersions = versions;/);
  assert.match(dialogSource, /invoke<LoaderVersion\[\]>\("get_loader_versions", \{ minecraftVersion: version, loader, refresh: false \}\)/);
  assert.match(dialogSource, /const loaderOptions: Loader\[\] = \["vanilla", "fabric", "neoforge", "forge", "quilt"\]/);
});

test("NeoForge metadata errors fail closed and disable instance creation", () => {
  assert.match(dialogSource, /setVersions\(\[\]\);\s*setVersion\(""\);\s*if \(!forceRefresh\) setError\(null\);\s*Promise\.all/);
  assert.match(dialogSource, /\.catch\(\(reason: unknown\) => \{\s*if \(current\) \{\s*console\.error\("Unable to retrieve Minecraft version information\.", reason\);\s*setError\(\{ key: "createDialog\.errors\.retrieveVersions" \}\);\s*\}\s*\}\)/);
  assert.match(dialogSource, /const canCreate = [\s\S]*?Boolean\(version\)/);
  assert.match(dialogSource, /<Button type="submit"/);
  assert.match(dialogSource, /disabled=\{!canCreate\}/);
});

test("metadata retry forces one refresh and disables repeat clicks while active", () => {
  assert.match(dialogSource, /const forceRefreshNextRef = useRef\(false\)/);
  assert.match(dialogSource, /const forceRefresh = forceRefreshNextRef\.current;\s*forceRefreshNextRef\.current = false/);
  assert.match(dialogSource, /refresh: forceRefresh/);
  assert.doesNotMatch(dialogSource, /refresh: metadataRefresh > 0/);
  assert.match(dialogSource, /disabled=\{isRetryingMetadata\}/);
});

test("Java requirement status is idle without a version and settles on metadata failure", () => {
  assert.match(dialogSource, /const \[javaRequirementStatus, setJavaRequirementStatus\] = useState<"idle" \| "checking" \| "resolved" \| "failed">\("idle"\)/);
  assert.match(dialogSource, /if \(!isOpen \|\| !version \|\| !isTauri\(\)\) \{[\s\S]*?setJavaRequirementStatus\("idle"\)/);
  assert.match(dialogSource, /setJavaRequirementStatus\("checking"\)[\s\S]*?get_minecraft_version/);
  assert.match(dialogSource, /setJavaRequirementStatus\("failed"\)/);
  assert.match(dialogSource, /createDialog\.errors\.verifyJava/);
  assert.match(dialogSource, /javaRequirementStatus === "checking"/);
});

test("Latest Snapshot world management explains where backups are and how to restore them", () => {
  assert.match(detailSource, /get_snapshot_world_backup_directory/);
  assert.match(detailSource, /detail\.worlds\.snapshotBackupNotice/);
  assert.match(detailSource, /detail\.worlds\.snapshotBackupRestore/);
  assert.match(detailSource, /managedInstance === "latest_snapshot"/);
});

test("managed cards only show version checking while unresolved and expose pending targets", () => {
  assert.match(cardSource, /const isCheckingVersion = !instance\.minecraftVersion && !instance\.versionResolved && !instance\.versionUpdateError;/);
  assert.match(cardSource, /const displayedVersion = instance\.minecraftVersion \|\| t\(isCheckingVersion \? "card\.checkingVersion" : "card\.versionUnavailable"\)/);
  assert.match(cardSource, /const managedTargetLabel = instance\.managedTargetVersion/);
});

test("Upload Icon label cannot wrap inside the instance icon actions", () => {
  assert.match(appCssSource, /\.create-icon-action\s*\{[^}]*white-space:\s*nowrap;/s);
});

test("NeoForge backend selector and install validation use official version metadata", () => {
  assert.match(commandSource, /get_neoforge_minecraft_versions[\s\S]*?compatible_minecraft_version_ids/);
  assert.match(loaderSource, /pub async fn compatible_minecraft_version_ids/);
  assert.match(loaderSource, /let metadata: NeoForgeVersions =\s*cached_json\("neoforge-versions", NEOFORGE_VERSIONS, refresh, None\)\.await\?/);
  assert.match(loaderSource, /async fn neo_forge\([\s\S]*?refresh: bool,[\s\S]*?neoforge_versions_from_metadata\(minecraft_version, metadata\.versions\)/);
});
