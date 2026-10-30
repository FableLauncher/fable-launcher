import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  createTauriUpdaterConfig,
  getTauriUpdaterEndpoint,
  getTauriUpdaterChannel,
  readTauriPublicKey,
  validateTauriPublicKey,
} from "../scripts/tauri-updater-config.mjs";
import { compareVersions, isNewerVersion } from "../src/features/updates/model.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

function validTauriPublicKey() {
  const keyBytes = Buffer.alloc(42);
  keyBytes[0] = 0x45;
  keyBytes[1] = 0x64;
  keyBytes.set(Buffer.from("0123456789ABCDEF", "hex"), 2);
  keyBytes.fill(1, 10);
  const minisignFile = [
    "untrusted comment: minisign public key: 0123456789ABCDEF",
    keyBytes.toString("base64"),
  ].join("\n");
  return Buffer.from(minisignFile, "utf8").toString("base64");
}

test("accepts Tauri CLI public-key file encoding and trims surrounding whitespace", () => {
  const key = validTauriPublicKey();
  assert.equal(validateTauriPublicKey(` \r\n${key}\n `), key);
  assert.equal(createTauriUpdaterConfig("beta", key).plugins.updater.pubkey, key);
});

test("rejects malformed or unsupported minisign public keys", () => {
  const validKey = validTauriPublicKey();
  const invalidKeys = [
    "",
    "not-base64",
    Buffer.from("arbitrary text", "utf8").toString("base64"),
    Buffer.from(
      "untrusted comment: minisign public key: 0123456789ABCDEF\ninvalid",
      "utf8",
    ).toString("base64"),
    Buffer.from(
      "untrusted comment: minisign public key: 0123456789ABCDEF\n"
        + Buffer.alloc(42).toString("base64"),
      "utf8",
    ).toString("base64"),
    `${validKey}\nextra`,
  ];

  for (const key of invalidKeys) {
    assert.throws(() => validateTauriPublicKey(key), /not a valid minisign public key/);
  }
});

test("reports a missing Tauri public-key file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fable-updater-key-test-"));
  try {
    await assert.rejects(
      readTauriPublicKey(join(directory, "missing.pub")),
      /public key file could not be read/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Beta builds use only the exact Beta release pointer", () => {
  assert.equal(
    getTauriUpdaterEndpoint("beta"),
    "https://github.com/FableLauncher/Installer/releases/download/Beta/latest.json",
  );
});

test("update version comparison handles numeric segments and prereleases", () => {
  assert.equal(compareVersions("0.1.10", "0.1.9"), 1);
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.10"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0-beta.10"), 1);
  assert.equal(compareVersions("1.0.0+build.2", "1.0.0+build.1"), 0);
  assert.equal(compareVersions("1.0.0", "0.999999999999999999999999.0"), 1);
  assert.equal(compareVersions("01.0.0", "1.0.0"), null);
  assert.equal(compareVersions("1.0.0-beta.01", "1.0.0-beta.1"), null);
  assert.equal(compareVersions("invalid", "1.0.0"), null);
  assert.equal(isNewerVersion("0.1.9", "0.1.10"), true);
  assert.equal(isNewerVersion("0.1.10", "0.1.10"), false);
  assert.equal(isNewerVersion("0.1.10", "0.1.9"), false);
});

test("Stable builds use only the exact Release pointer", () => {
  assert.equal(
    getTauriUpdaterEndpoint("stable"),
    "https://github.com/FableLauncher/Installer/releases/download/Release/latest.json",
  );
});

test("channel metadata rejects arbitrary values and never adds endpoint fallbacks", async () => {
  assert.equal(getTauriUpdaterChannel(true), "beta");
  assert.equal(getTauriUpdaterChannel(false), "stable");
  for (const invalid of ["Beta", "Release", "beta", "stable", undefined]) {
    assert.throws(() => getTauriUpdaterChannel(invalid), /explicitly select/);
  }
  for (const invalid of ["Beta-preview", "Release-candidate", "Beta", "Release"]) {
    assert.throws(() => getTauriUpdaterEndpoint(invalid), /exactly beta or stable/);
  }
  const publicKey = validTauriPublicKey();
  const config = createTauriUpdaterConfig("beta", publicKey);
  assert.deepEqual(config.bundle, {
    createUpdaterArtifacts: true,
    targets: ["nsis"],
  });
  assert.deepEqual(config.plugins.updater, {
    requireSignedVersion: true,
    pubkey: publicKey,
    endpoints: ["https://github.com/FableLauncher/Installer/releases/download/Beta/latest.json"],
  });
});

test("updater is disabled by default and requires an explicit signing configuration", async () => {
  const config = JSON.parse(await read("../src-tauri/tauri.conf.json"));
  const build = await read("../src-tauri/build.rs");
  const runner = await read("../scripts/run-tauri.mjs");
  const native = await read("../src-tauri/src/updater.rs");
  const nativeEntry = await read("../src-tauri/src/lib.rs");
  assert.equal(config.bundle.createUpdaterArtifacts, false);
  assert.equal(config.plugins?.updater, undefined);
  assert.match(build, /FABLE_TAURI_UPDATER_ENABLED/);
  assert.match(runner, /FABLE_TAURI_UPDATER_ENABLED === "1"/);
  assert.match(runner, /environment\.FABLE_TAURI_UPDATER_ENABLED = "0"/);
  assert.match(runner, /FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH/);
  assert.match(runner, /TAURI_SIGNING_PRIVATE_KEY/);
  assert.match(native, /env!\("FABLE_TAURI_UPDATER_ENABLED"\) == "true"/);
  assert.match(nativeEntry, /if updater::enabled\(\)[\s\S]*tauri_plugin_updater::Builder/);
});

test("updater-enabled builds fail closed when signing configuration is missing", () => {
  const environment = { ...process.env, FABLE_TAURI_UPDATER_ENABLED: "1" };
  delete environment.FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH;
  delete environment.TAURI_SIGNING_PRIVATE_KEY;
  delete environment.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  const runnerPath = fileURLToPath(new URL("../scripts/run-tauri.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [runnerPath, "build"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: environment,
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Updater enablement requires FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH/);
});

test("release script requires signing and copies only matching versioned NSIS artifacts", async () => {
  const script = await read("../build-release.cmd");
  assert.match(script, /if not defined FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH/);
  assert.match(script, /if not defined TAURI_SIGNING_PRIVATE_KEY/);
  assert.match(script, /set "FABLE_TAURI_UPDATER_ENABLED=1"/);
  assert.match(script, /0\\\.1\\\.10/);
  assert.match(script, /beta:\\s\*true/);
  assert.match(script, /npm run tauri build -- --bundles nsis/);
  assert.match(script, /Fable Launcher_0\.1\.10_x64-setup\.exe\.sig/);
  assert.match(script, /fc \/b/);
  assert.match(script, /Refusing to overwrite/);
  assert.doesNotMatch(script, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD=.*[^%]/);
});

test("manual Inno installer is separate, versioned, and preserves user data", async () => {
  const script = await read("../installer/FableLauncher-Inno.iss");
  assert.match(script, /#define AppIdentifier "com\.fablelauncher\.app"/);
  assert.match(script, /AppId=\{#AppIdentifier\}-manual/);
  assert.match(script, /#define AppVersion "0\.1\.10"/);
  assert.match(script, /DefaultDirName=\{localappdata\}\\Fable Launcher Manual/);
  assert.match(script, /OutputBaseFilename=FableLauncher-\{#AppVersion\}-windows-x86_64-inno-setup/);
  assert.match(script, /UsePreviousAppDir=yes/);
  assert.match(script, /Source: "\.\.\\src-tauri\\target\\release\\fable-launcher\.exe"/);
  assert.match(script, /InitializeSetup\(\)/);
  assert.match(script, /MB_YESNO/);
  assert.doesNotMatch(script, /\[UninstallDelete\]/);
  assert.doesNotMatch(script, /com\.fablelauncher\.app_is1.*Uninstall/);
});

test("updater release metadata and signatures are checked only by Tauri's updater API", async () => {
  const app = await read("../src/App.tsx");
  const capability = await read("../src-tauri/src/lib.rs");
  assert.match(app, /check as checkTauriForUpdates/);
  assert.match(app, /await checkTauriForUpdates\(\)/);
  assert.match(app, /update\.downloadAndInstall\(\(event\)/);
  assert.match(app, /get_update_capability/);
  assert.match(capability, /if updater::enabled\(\)/);
  assert.doesNotMatch(app, /install_ready_update|retry_update_download|install_critical_update/);
  assert.doesNotMatch(capability, /Command::new|std::process::Command/);
  assert.match(app, /downloadAndInstall\(\(event\)/);
  assert.match(app, /event\.event === "Progress"/);
  assert.match(app, /updateCheckRef\.current/);
  assert.match(app, /Update no longer available/);
  assert.match(app, /const changedVersion = update\.version/);
});

test("startup remains independent of update network access and still loads saved accounts", async () => {
  const startup = await read("../src-tauri/src/startup.rs");
  const app = await read("../src/App.tsx");
  const model = await read("../src/features/startup/model.ts");
  assert.match(startup, /get_account_state/);
  assert.doesNotMatch(startup, /prepare_startup_update|check_for_updates/);
  assert.match(model, /stage === "checkingUpdates"/);
  assert.match(app, /capability\.enabled/);
});

test("loading screen uses update-check text only for its actual check stage", async () => {
  const model = await read("../src/features/startup/model.ts");
  const app = await read("../src/App.tsx");
  assert.match(model, /stage === "checkingUpdates"\s*\?\s*"Checking for updates\.\.\."/);
  assert.match(model, /:\s*"Starting Fable Launcher\.\.\."/);
  assert.match(app, /if \(!capability\.enabled\)/);
  assert.match(app, /await checkTauriForUpdates\(\)/);
  assert.doesNotMatch(app, /update-progress/);
});

test("the legacy installer helper and custom manifest implementation are removed", async () => {
  const main = await read("../src-tauri/src/main.rs");
  const nativeUpdater = await read("../src-tauri/src/updater.rs");
  const nativeEntry = await read("../src-tauri/src/lib.rs");
  assert.doesNotMatch(main, /fable-updater-helper/);
  assert.doesNotMatch(nativeUpdater, /std::process|Command::new|installer/);
  assert.doesNotMatch(nativeEntry, /run_updater_helper|install_ready_update|install_critical_update/);
  await assert.rejects(access(new URL("../src-tauri/src/bin/fable-updater.rs", import.meta.url)));
  await assert.rejects(access(new URL("../scripts/update-manifest.mjs", import.meta.url)));
  await assert.rejects(access(new URL("../installer/FableLauncher.iss", import.meta.url)));
});

test("the read-only harness is off by default and requires the exact build-time guard conditions", async () => {
  const build = await read("../src-tauri/build.rs");
  const app = await read("../src/App.tsx");
  const vite = await read("../vite.config.ts");

  assert.match(build, /FABLE_INNO_READ_ONLY_HARNESS_ENABLED/);
  assert.match(build, /FABLE_INNO_TRUST_MODE.*test/);
  assert.match(build, /FABLE_INNO_READ_ONLY_CHECK_ENABLED.*1/);
  assert.match(build, /FABLE_INNO_READ_ONLY_HARNESS_ENABLED.*1/);
  assert.match(build, /panic!\(.*harness.*\)/);
  assert.match(vite, /FABLE_INNO_READ_ONLY_HARNESS_ENABLED/);
  assert.match(app, /check_inno_manifest_read_only/);
  assert.match(app, /shouldAutoCheckInnoUpdates|INNO_READ_ONLY_HARNESS_ENABLED/);
});

test("harness mode disables the startup auto-check while leaving ordinary updater behavior intact", async () => {
  const app = await read("../src/App.tsx");
  const native = await read("../src-tauri/src/updater.rs");

  assert.match(app, /const shouldAutoCheckInnoUpdates = \(\) => false;/);
  assert.match(app, /if \(isTauri\(\)\s*&&\s*shouldAutoCheckInnoUpdates\(\)\)/);
  assert.match(app, /invoke\("check_inno_manifest_read_only"\)/);
  assert.doesNotMatch(app, /invoke\("check_inno_update"\)/);
  assert.match(app, /const checkForUpdates = async \(\): Promise<StartupUpdateStatus> => \{[\s\S]*checkTauriForUpdates\(\)/);
  assert.match(native, /env!\("FABLE_TAURI_UPDATER_ENABLED"\) == "true"/);
});

test("the read-only harness stays hidden unless the dedicated test build is enabled", async () => {
  const app = await read("../src/App.tsx");
  assert.match(app, /Read-Only Manifest Check|Run Read-Only Manifest Check/);
  assert.match(app, /const isReadOnlyHarnessEnabled/);
  assert.match(app, /showReadOnlyHarness/);
});
