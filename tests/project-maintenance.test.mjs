// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const viteConfig = readFileSync(join(root, "vite.config.ts"), "utf8");
const tauriLib = readFileSync(join(root, "src-tauri/src/lib.rs"), "utf8");
const importSource = readFileSync(join(root, "src-tauri/src/instances/import.rs"), "utf8");
const loaderSource = readFileSync(join(root, "src-tauri/src/loaders.rs"), "utf8");
const skinSource = readFileSync(join(root, "src-tauri/src/skins.rs"), "utf8");
const eligibleExtensions = new Set([".ts", ".tsx", ".css", ".mjs", ".js", ".rs", ".cmd", ".iss"]);
const eligibleFiles = [
  "build-release.cmd",
  "src-tauri/Cargo.toml",
];
const templateScaffoldFiles = [
  "vite.config.ts",
  "index.html",
  "tsconfig.json",
  "tsconfig.node.json",
  ".gitignore",
  "src-tauri/build.rs",
  "src-tauri/src/main.rs",
];

function collectEligibleFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const relativePath = relative(root, path).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      if (/(^|\/)(assets|gen|icons|target|node_modules|dist|release|artifacts)(\/|$)/.test(relativePath)) continue;
      files.push(...collectEligibleFiles(path));
    } else if (eligibleExtensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) {
      files.push(relativePath);
    }
  }
  return files;
}

for (const sourceDirectory of ["src", "src-tauri/src", "scripts", "tests", "installer"]) {
  eligibleFiles.push(...collectEligibleFiles(join(root, sourceDirectory)).filter((file) => !templateScaffoldFiles.includes(file)));
}

test("Vite production output keeps dependency-aware chunking enabled", () => {
  assert.doesNotMatch(viteConfig, /codeSplitting/);
});

test("production build type-checks the Node-side Vite configuration", () => {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.match(packageJson.scripts.build, /tsc\s+&&\s+tsc --noEmit -p tsconfig\.node\.json/);
});

test("Rust production builds exclude test-only helpers and do not retain an unregistered import command", () => {
  assert.doesNotMatch(tauriLib, /instances::import::import_library_candidate/);
  assert.doesNotMatch(importSource, /pub async fn import_library_candidate\s*\(/);
  assert.doesNotMatch(importSource, /fn safe_candidate_directory\s*\(/);
  assert.match(loaderSource, /#\[cfg\(test\)\]\s*pub\(crate\) async fn compatible_versions_cancellable/);
  assert.match(skinSource, /#\[cfg\(test\)\]\s*fn from_minecraft_variant/);
  assert.match(skinSource, /#\[cfg\(test\)\]\s*fn find_duplicate_skin/);
  assert.match(skinSource, /#\[cfg\(test\)\]\s*fn valid_cape_texture_url/);
  assert.match(skinSource, /#\[cfg\(test\)\]\s*fn valid_minecraft_skin_url/);
});

test("first-party sources declare Wisp Studios Apache-2.0 without touching excluded assets", () => {
  const missing = eligibleFiles.filter((file) => {
    const content = readFileSync(join(root, file), "utf8").slice(0, 320);
    return !content.includes("Copyright 2026 Wisp Studios") || !content.includes("SPDX-License-Identifier: Apache-2.0");
  });
  assert.deepEqual(missing, []);
  assert.equal(eligibleFiles.some((file) => file.startsWith("src/assets/")), false);
  assert.equal(eligibleFiles.some((file) => file.startsWith("public/")), false);
});

test("uncertain Tauri/Vite scaffolding is excluded from Wisp copyright claims", () => {
  for (const file of templateScaffoldFiles) {
    const content = readFileSync(join(root, file), "utf8").slice(0, 320);
    assert.doesNotMatch(content, /Copyright 2026 Wisp Studios|SPDX-License-Identifier: Apache-2\.0/);
  }
  const notice = readFileSync(join(root, "NOTICE"), "utf8");
  assert.match(notice, /template-derived scaffolding[\s\S]*upstream ownership verification/i);
});

test("Apache license and NOTICE accurately scope Wisp Studios first-party code", () => {
  const license = readFileSync(join(root, "LICENSE"), "utf8");
  const noticePath = join(root, "NOTICE");
  const notice = existsSync(noticePath) ? readFileSync(noticePath, "utf8") : "";
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const cargoToml = readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8");

  assert.match(license, /Apache License[\s\S]*Version 2\.0, January 2004/);
  assert.match(license, /END OF TERMS AND CONDITIONS[\s\S]*APPENDIX:/);
  assert.match(notice, /Copyright 2026 Wisp Studios/);
  assert.match(notice, /first-party[\s\S]*Apache-2\.0/i);
  assert.match(notice, /third-party|third party/i);
  assert.match(readme, /first-party code[\s\S]*Apache-2\.0/i);
  assert.equal(packageJson.license, "Apache-2.0");
  assert.match(cargoToml, /^license\s*=\s*"Apache-2\.0"/m);
  assert.match(cargoToml, /^authors\s*=\s*\["Wisp Studios"\]/m);
});