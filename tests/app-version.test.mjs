import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { APP_VERSION, getAppReleaseIdentifier, getBetaReleaseInfo } from "../src/config/appVersion.ts";
import { AppVersionLabel } from "../src/components/layout/AppVersionLabel.ts";
import { syncAppVersion } from "../scripts/sync-app-version.mjs";

test("central application version retains the verified project version and boolean beta flag", () => {
  assert.match(APP_VERSION.version, /^\d+\.\d+\.\d+$/);
  assert.equal(typeof APP_VERSION.beta, "boolean");
});

test("the shared version label renders the configured version and beta badge", () => {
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

test("the title bar and About section use the shared version label", async () => {
  const topBar = await readFile(new URL("../src/components/layout/TopBar.tsx", import.meta.url), "utf8");
  const settings = await readFile(new URL("../src/pages/Settings.tsx", import.meta.url), "utf8");
  const betaWarning = await readFile(new URL("../src/components/layout/BetaWarningDialog.tsx", import.meta.url), "utf8");

  assert.match(topBar, /<AppVersionLabel className="topbar-version" prefix="v" \/>/);
  assert.match(settings, /<AppVersionLabel className="global-settings-version" prefix="v" \/>/);
  assert.doesNotMatch(`${topBar}\n${settings}\n${betaWarning}`, /0\.1\.0-beta|Fable Launcher\/0\.1\.0/);
});

test("beta warning presentation follows its supplied release configuration", () => {
  const beta = getBetaReleaseInfo({ version: "2.4.0", beta: true });
  assert.equal(beta?.releaseIdentifier, "v2.4.0-beta");
  assert.equal(beta?.warningTitle, "Fable Launcher v2.4.0-beta may be unstable.");
  assert.equal(getBetaReleaseInfo({ version: "2.4.0", beta: false }), null);
  assert.equal(getAppReleaseIdentifier({ version: "2.4.0", beta: false }), "v2.4.0");
});

test("build metadata synchronization updates only launcher version fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-version-test-"));
  await mkdir(join(root, "src", "config"), { recursive: true });
  await mkdir(join(root, "src-tauri"), { recursive: true });

  try {
    await writeFile(join(root, "src", "config", "appVersion.ts"), `export const APP_VERSION = {
  version: "2.4.0",
  beta: false,
} as const;
`);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "fable-launcher", version: "0.1.1", description: "keep me" }, null, 2));
    await writeFile(join(root, "package-lock.json"), JSON.stringify({
      name: "fable-launcher",
      version: "0.1.1",
      packages: { "": { name: "fable-launcher", version: "0.1.1", dependencies: { react: "^19" } } },
    }, null, 2));
    await writeFile(join(root, "src-tauri", "tauri.conf.json"), JSON.stringify({
      productName: "Fable Launcher",
      version: "0.1.1",
      identifier: "com.fablelauncher.app",
      bundle: { active: true },
    }, null, 2));
    await writeFile(join(root, "src-tauri", "Cargo.toml"), `[package]
name = "fable-launcher"
version = "0.1.1"
edition = "2021"

[dependencies]
serde = "1"
`);
    await writeFile(join(root, "src-tauri", "Cargo.lock"), `[[package]]
name = "fable-launcher"
version = "0.1.1"
dependencies = [
 "serde",
]
`);

    await syncAppVersion(root);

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
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
