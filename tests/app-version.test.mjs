// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { APP_VERSION, getAppReleaseIdentifier, getBetaReleaseInfo } from "../src/config/appVersion.ts";
import { AppVersionLabel } from "../src/components/layout/AppVersionLabel.ts";
import { checkAppVersionConsistency, readAppVersion, syncAppVersion } from "../scripts/sync-app-version.mjs";

const extractor = fileURLToPath(new URL("../scripts/extract-app-version.mjs", import.meta.url));

async function createVersionFixture(root, config = `export const APP_VERSION = {
  version: "2.4.0",
  beta: false,
} as const;
`) {
  await mkdir(join(root, "src", "config"), { recursive: true });
  await mkdir(join(root, "src-tauri"), { recursive: true });
  await mkdir(join(root, "release", "0.1.0"), { recursive: true });
  await writeFile(join(root, "src", "config", "appVersion.ts"), config);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "fable-launcher", version: "0.1.0", description: "keep me" }, null, 2));
  await writeFile(join(root, "package-lock.json"), JSON.stringify({
    name: "fable-launcher",
    version: "0.1.0",
    packages: { "": { name: "fable-launcher", version: "0.1.0", dependencies: { react: "^19" } } },
  }, null, 2));
  await writeFile(join(root, "src-tauri", "tauri.conf.json"), JSON.stringify({
    productName: "Fable Launcher",
    version: "0.1.0",
    identifier: "com.fablelauncher.app",
    bundle: { active: true },
  }, null, 2));
  await writeFile(join(root, "src-tauri", "Cargo.toml"), `[package]\nname = "fable-launcher"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nserde = "1"\n`);
  await writeFile(join(root, "src-tauri", "Cargo.lock"), `[[package]]\nname = "fable-launcher"\nversion = "0.1.0"\ndependencies = [\n "serde",\n]\n\n[[package]]\nname = "unrelated-dependency"\nversion = "7.8.9"\n`);
  const manifest = {
    version: "0.1.0",
    releaseSequence: 41,
    issuedAt: "2026-10-01T00:00:00Z",
    expiresAt: "2026-10-31T00:00:00Z",
    signature: { keyId: "separate-signing-key", value: "untouched" },
  };
  await writeFile(join(root, "release", "0.1.0", "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

test("central application version matches the package version and retains its beta flag", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(APP_VERSION.version, /^\d+\.\d+\.\d+$/);
  assert.equal(APP_VERSION.version, packageJson.version);
  assert.equal(typeof APP_VERSION.beta, "boolean");
  assert.equal(APP_VERSION.beta, true);
});

test("Vite uses the existing Fable application icon as its favicon", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const icon = await readFile(new URL("../src-tauri/icons/32x32.png", import.meta.url));
  assert.match(html, /<link rel="icon" type="image\/png" sizes="32x32" href="\/src-tauri\/icons\/32x32\.png"\s*\/>/);
  assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

test("the shared version label renders the configured version and beta badge", async () => {
  const { initializeI18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const markup = renderToStaticMarkup(createElement(AppVersionLabel, { className: "version", prefix: "v" }));
  assert.match(markup, new RegExp(`v${APP_VERSION.version.replaceAll(".", "\\.")}`));
  assert.match(markup, /aria-label="Beta release"/);
  assert.match(markup, />BETA<\/span>/);
});

test("the shared version label omits the badge for a non-beta release", () => {
  const markup = renderToStaticMarkup(createElement(AppVersionLabel, {
    config: { version: "2.4.0", beta: false },
  }));
  assert.match(markup, />2\.4\.0<\/span>/);
  assert.doesNotMatch(markup, /BETA|Beta release/);
});

test("the title bar uses the shared version label and About reads the configured app version", async () => {
  const topBar = await readFile(new URL("../src/components/layout/TopBar.tsx", import.meta.url), "utf8");
  const settings = await readFile(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const betaWarning = await readFile(new URL("../src/components/layout/BetaWarningDialog.tsx", import.meta.url), "utf8");

  assert.match(topBar, /<AppVersionLabel className="topbar-version" prefix="v" \/>/);
  assert.match(settings, /t\("ui\.version"\)/);
  assert.match(settings, /<strong>\{APP_VERSION\.version\}<\/strong>/);
  assert.match(settings, /t\(APP_VERSION\.beta \? "ui\.beta" : "ui\.stable"\)/);
  assert.doesNotMatch(`${topBar}\n${settings}\n${betaWarning}`, /0\.1\.0-beta|Fable Launcher\/0\.1\.0/);
});

test("window controls expose their localized label as a semantic group", async () => {
  const topBar = await readFile(new URL("../src/components/layout/TopBar.tsx", import.meta.url), "utf8");

  assert.match(topBar, /<div className="window-controls" role="group" aria-label=\{t\("topBar\.windowControls"\)\}>/);
});

test("beta warning presentation follows its supplied release configuration", () => {
  const beta = getBetaReleaseInfo({ version: "2.4.0", beta: true });
  assert.equal(beta?.releaseIdentifier, "v2.4.0-beta");
  assert.equal(beta?.warningTitle, "Fable Launcher v2.4.0-beta may be unstable.");
  assert.equal(getBetaReleaseInfo({ version: "2.4.0", beta: false }), null);
  assert.equal(getAppReleaseIdentifier({ version: "2.4.0", beta: false }), "v2.4.0");
});

test("version synchronization updates only launcher metadata, preserves release sequence, and is idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-version-test-"));

  try {
    const releaseMetadata = await createVersionFixture(root);
    const first = await syncAppVersion(root);
    const second = await syncAppVersion(root);
    assert.equal(first.version, "2.4.0");
    assert.equal(first.changedFiles.length, 5);
    assert.deepEqual(second.changedFiles, []);
    assert.deepEqual(await checkAppVersionConsistency(root), { version: "2.4.0" });
    assert.deepEqual(await readAppVersion(root), { version: "2.4.0", beta: false });

    const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const packageLock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
    const tauri = JSON.parse(await readFile(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
    const cargo = await readFile(join(root, "src-tauri", "Cargo.toml"), "utf8");
    const cargoLock = await readFile(join(root, "src-tauri", "Cargo.lock"), "utf8");

    assert.equal(packageJson.version, "2.4.0");
    assert.equal(packageJson.description, "keep me");
    assert.equal(packageLock.version, "2.4.0");
    assert.equal(packageLock.packages[""].version, "2.4.0");
    assert.deepEqual(tauri.bundle, { active: true });
    assert.equal(tauri.identifier, "com.fablelauncher.app");
    assert.equal(tauri.version, "2.4.0");
    assert.match(cargo, /^version = "2\.4\.0"$/m);
    assert.match(cargo, /serde = "1"/);
    assert.match(cargoLock, /^version = "2\.4\.0"$/m);
    assert.match(cargoLock, /name = "unrelated-dependency"\nversion = "7\.8\.9"/);
    assert.deepEqual(JSON.parse(await readFile(join(root, "release", "0.1.0", "manifest.json"), "utf8")), releaseMetadata);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid or duplicate authoritative configuration fails before writing metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-invalid-version-test-"));
  try {
    await createVersionFixture(root);
    const packagePath = join(root, "package.json");
    const originalPackage = await readFile(packagePath, "utf8");
    const invalidConfigs = [
      'export const APP_VERSION = { version: "01.2.3", beta: true } as const;\n',
      'export const APP_VERSION = { version: "2.4.0", beta: "true" } as const;\n',
      'export const APP_VERSION = { version: "2.4.0", version: "2.4.1", beta: true } as const;\n',
      'export const APP_VERSION = { version: "2.4.0", beta: true };\n',
      'export const APP_VERSION = { version: "2.4.0", beta: true } as const;\nexport const APP_VERSION = { version: "2.4.1", beta: false } as const;\n',
      'export const APP_VERSION = { version: "2.4.0", beta: true as const } as const;\n',
      'export const APP_VERSION = { version: "2.4.0", beta: true as const } as const;\nsyntax error',
    ];

    for (const config of invalidConfigs) {
      await writeFile(join(root, "src", "config", "appVersion.ts"), config);
      await assert.rejects(syncAppVersion(root));
      assert.equal(await readFile(packagePath, "utf8"), originalPackage);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("consistency check rejects stale generated version metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-version-drift-test-"));
  try {
    await createVersionFixture(root, `export const APP_VERSION = {
  version: "0.2.1",
  beta: true,
} as const;\n`);
    await syncAppVersion(root);
    const packagePath = join(root, "package.json");
    const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
    packageJson.version = "9.9.9";
    await writeFile(packagePath, JSON.stringify(packageJson, null, 2));

    await assert.rejects(checkAppVersionConsistency(root), /out of sync with appVersion\.ts/);
    await syncAppVersion(root);
    assert.deepEqual(await checkAppVersionConsistency(root), { version: "0.2.1" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
