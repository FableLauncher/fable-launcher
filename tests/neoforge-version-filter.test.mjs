import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const dialogSource = readFileSync(new URL("../src/components/instances/InstanceDialogs.tsx", import.meta.url), "utf8");
const loaderSource = readFileSync(new URL("../src-tauri/src/loaders.rs", import.meta.url), "utf8");
const commandSource = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

test("NeoForge selector uses backend compatibility metadata without changing other loader choices", () => {
  assert.match(dialogSource, /loader === "neoforge"\s*\?\s*versions\.filter\(\(item\) => neoForgeMinecraftVersions\?\.includes\(item\.id\)\)\s*:\s*versions/);
  assert.match(dialogSource, /invoke<string\[\]>\("get_neoforge_minecraft_versions", \{ includeSnapshots \}\)/);
  assert.match(dialogSource, /invoke<LoaderVersion\[\]>\("get_loader_versions", \{ minecraftVersion: version, loader \}\)/);
  assert.match(dialogSource, /const loaderOptions: Loader\[\] = \["vanilla", "fabric", "neoforge", "forge", "quilt"\]/);
});

test("NeoForge metadata errors fail closed and disable instance creation", () => {
  assert.match(dialogSource, /setNeoForgeMinecraftVersions\(\[\]\);\s*setVersion\(""\);/);
  assert.match(dialogSource, /Unable to load NeoForge compatibility metadata/);
  assert.match(dialogSource, /loader !== "neoforge" \|\| \(!neoForgeMinecraftVersionsLoading && !neoForgeMetadataError && Boolean\(neoForgeMinecraftVersions\?\.includes\(version\)\)\)/);
});

test("NeoForge backend selector and install validation use official version metadata", () => {
  assert.match(commandSource, /get_neoforge_minecraft_versions[\s\S]*?compatible_minecraft_version_ids/);
  assert.match(loaderSource, /pub async fn compatible_minecraft_version_ids/);
  assert.match(loaderSource, /let metadata: NeoForgeVersions = json\(NEOFORGE_VERSIONS\)\.await\?/);
  assert.match(loaderSource, /async fn neo_forge\(minecraft_version: &str\)[\s\S]*?neoforge_versions_from_metadata/);
});
