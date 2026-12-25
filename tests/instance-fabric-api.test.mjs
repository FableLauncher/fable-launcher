// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const contentSource = readFileSync(new URL("../src-tauri/src/instances/content.rs", import.meta.url), "utf8");
const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const detailSource = readFileSync(new URL("../src/pages/InstanceDetail.tsx", import.meta.url), "utf8");
const contentViewSource = readFileSync(new URL("../src/components/instances/InstanceContentView.tsx", import.meta.url), "utf8");
const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");

test("Fabric API setup uses the official project and stable exact-loader-compatible releases", () => {
  assert.match(contentSource, /const FABRIC_API_PROJECT_ID: &str = "P7dR8mSH"/);
  assert.match(contentSource, /fn latest_stable_fabric_api_version/);
  assert.match(contentSource, /version\.version_type == "release"/);
  assert.match(contentSource, /is_compatible\(version, instance, ProjectType::Mod\)/);
  assert.match(contentSource, /primary_file\(version\)/);
  assert.match(contentSource, /FABRIC_API_CHECK_INTERVAL_SECS: u64 = 24 \* 60 \* 60/);
  assert.match(contentSource, /fabric_api_checked_at = Some\(now\)/);
});

test("Fabric setup runs after successful new-instance installation and on opening a ready Fabric overview", () => {
  const processorStart = appSource.indexOf("const processInstallationJob = async");
  const processorEnd = appSource.indexOf(
    "installationQueueRef.current?.setProcessor(processInstallationJob)",
    processorStart,
  );
  assert.notEqual(processorStart, -1);
  assert.notEqual(processorEnd, -1);
  const processor = appSource.slice(processorStart, processorEnd);
  assert.match(
    processor,
    /await invoke\("install_minecraft", \{ instanceId: instance\.id \}\);[\s\S]*?await refreshInstances\(\);[\s\S]*?const latestInstance = findInstance\(instance\.id\) \?\? instance;[\s\S]*?if \(job\.kind === "minecraft" && latestInstance\.status === "ready" && latestInstance\.loader === "fabric"\) \{[\s\S]*?await ensureFabricApiDirect\(instance\.id\);/,
  );
  assert.match(processor, /catch \(error: unknown\) \{[\s\S]*?showAppToast\("fabricApiInstallFailed", undefined, "error"\)/);
  assert.match(appSource, /invoke<ContentInstallResult>\("ensure_fabric_api", \{ instanceId \}\)/);
  assert.match(detailSource, /instance\.loader !== "fabric" \|\| instance\.status !== "ready" \|\| running/);
  assert.match(detailSource, /onEnsureFabricApiRef\.current\(instance\.id\)/);
  assert.match(detailSource, /detail\.fabric|detail\.errors\.fabricInstall/);
});

test("Fabric setup uses the existing transactional mod installer and detects untracked API jars", () => {
  const commandStart = contentSource.indexOf("pub async fn ensure_fabric_api");
  const commandEnd = contentSource.indexOf("#[tauri::command]", commandStart + 10);
  const command = contentSource.slice(commandStart, commandEnd);
  assert.match(command, /install_inner\(/);
  assert.match(command, /vec!\[FABRIC_API_PROJECT_ID\.to_string\(\)\]/);
  assert.match(command, /current_record\.as_ref\(\)\.map\(\|record\| record\.id\.clone\(\)\)/);
  assert.match(command, /has_untracked_fabric_api_file\(&instance\)/);
  assert.match(command, /report_install_stage/);
});

test("Vanilla Instance Content hides only Mods while modded loaders and Discover Mods remain", () => {
  assert.match(contentViewSource, /loader\.toLowerCase\(\) === "vanilla" \? vanillaCategories : categories/);
  assert.match(contentViewSource, /const vanillaCategories: InstanceContentCategory\[\] = \["Resource Packs", "Shaders", "Data Packs"\]/);
  assert.match(detailSource, /instance\.loader === "vanilla" && contentCategory === "Mods"/);
  assert.match(browseSource, /"Mods"/);
  assert.match(browseSource, /selectCategory\(tab\)/);
});
