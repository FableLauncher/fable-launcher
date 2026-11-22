// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
import {
  compareVersions,
  formatDownloadProgress,
  formatDownloadSize,
  isNewerVersion,
  shouldBlockLauncherStartupForInnoUpdate,
} from "../src/features/updates/model.ts";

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

test("an unavailable release feed does not block startup but update validation failures do", () => {
  assert.equal(shouldBlockLauncherStartupForInnoUpdate({ status: "failed", errorCode: "releaseCheckFailed" }), false);
  assert.equal(shouldBlockLauncherStartupForInnoUpdate({ status: "failed", errorCode: "releaseVersionInvalid" }), true);
  assert.equal(shouldBlockLauncherStartupForInnoUpdate({ status: "failed", errorCode: "checksumMismatch" }), true);
  assert.equal(shouldBlockLauncherStartupForInnoUpdate({ status: "upToDate", errorCode: null }), false);
});

test("launcher update download sizes use decimal MB and GB without inventing unknown totals", () => {
  assert.equal(formatDownloadSize(12_400_000), "12.4 MB");
  assert.equal(formatDownloadSize(1_250_000_000), "1.3 GB");
  assert.equal(formatDownloadProgress(12_400_000, 25_800_000), "12.4 MB / 25.8 MB");
  assert.equal(formatDownloadProgress(12_400_000, null), "12.4 MB downloaded");
  assert.equal(formatDownloadProgress(0, 0), "0.0 MB / 0.0 MB");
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

test("signed release script requires signing and copies only matching versioned NSIS artifacts", async () => {
  const script = await read("../build-signed-release.cmd");
  assert.match(script, /if not defined FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH/);
  assert.match(script, /if not defined TAURI_SIGNING_PRIVATE_KEY/);
  assert.match(script, /set "FABLE_TAURI_UPDATER_ENABLED=1"/);
  assert.match(script, /scripts\\extract-app-version\.mjs version/);
  assert.match(script, /scripts\\extract-app-version\.mjs beta/);
  assert.match(script, /RELEASE_BETA/);
  assert.match(script, /INSTALLER=Fable Launcher_%RELEASE_VERSION%_x64-setup\.exe/);
  assert.match(script, /npm run tauri build -- --bundles nsis --features custom-protocol/);
  assert.match(script, /fc \/b/);
  assert.match(script, /Refusing to overwrite/);
  assert.doesNotMatch(script, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD=.*[^%]/);
  const nsisBuild = script.indexOf("npm run tauri build -- --bundles nsis --features custom-protocol");
  const innoBuild = script.indexOf("Building isolated Inno launcher binaries with the Tauri updater disabled");
  assert.ok(nsisBuild > 0);
  assert.ok(innoBuild > nsisBuild);
  assert.match(script, /set "FABLE_TAURI_UPDATER_ENABLED=1"/);
  assert.match(script, /set "INNO_TARGET_DIR=%~dp0src-tauri\\target-inno"/);
  assert.match(script, /set "CARGO_TARGET_DIR=%INNO_TARGET_DIR%"[\s\S]*?set "FABLE_TAURI_UPDATER_ENABLED=0"[\s\S]*?--bin fable-launcher/);
  assert.match(script, /set "FABLE_INNO_APP_DIR=%INNO_BINARY_DIR%"/);
  assert.match(script, /if not exist "%BUNDLE_DIR%\\%SIGNATURE%"/);
  assert.match(script, /fc \/b "%BUNDLE_DIR%\\%SIGNATURE%"/);
  assert.match(script, /INNO_INSTALLER_SHA256/);
  assert.doesNotMatch(script, /FABLE_INNO_SIGNTOOL_PATH|FABLE_INNO_CERT_SHA1|FABLE_INNO_EXPECTED_PUBLISHER_SUBJECT|FABLE_INNO_TIMESTAMP_URL|Get-AuthenticodeSignature/);
});

test("manual Inno installer is separate, versioned, and preserves user data", async () => {
  const script = await read("../installer/FableLauncher-Inno.iss");
  assert.match(script, /#define AppIdentifier "com\.fablelauncher\.app"/);
  assert.match(script, /#define ManualAppId "com\.fablelauncher\.app-manual"/);
  assert.match(script, /AppId=\{#ManualAppId\}/);
  assert.match(script, /AppName=\{#AppName\}/);
  assert.match(script, /AppVersion=\{#AppVersion\}/);
  assert.match(script, /AppVerName=\{#AppName\} \{#AppVersion\} \{#AppBuildType\}/);
  assert.doesNotMatch(script, /#define AppVersion|#define AppChannel/);
  assert.match(script, /DefaultDirName=\{localappdata\}\\Fable Launcher Manual\r?\n/);
  assert.match(script, /UninstallDisplayName=\{#AppName\}/);
  assert.match(script, /\{autoprograms\}\\\{#AppName\}/);
  assert.match(script, /\{autodesktop\}\\\{#AppName\}/);
  assert.match(script, /OutputBaseFilename=\{#AppInstallerBaseFilename\}/);
  assert.match(script, /OutputDir=\.\.\\release\\\{#AppVersion\} \{#AppBuildType\}/);
  assert.match(script, /UsePreviousAppDir=no/);
  assert.match(script, /AppMutex=FableLauncherManual/);
  assert.match(script, /CloseApplications=no/);
  assert.match(script, /RestartApplications=no/);
  assert.match(script, /#define AppBinaryDir GetEnv\("FABLE_INNO_APP_DIR"\)/);
  assert.match(script, /Source: "\{#AppBinaryDir\}\\fable-launcher\.exe"/);
  assert.match(script, /InitializeSetup\(\)/);
  assert.match(script, /MB_YESNO/);
  assert.match(script, /function ExistingManualInstallationMatchesAppDir\(\)/);
  assert.doesNotMatch(script, /ExistingInstallationDetected\(\) and not ExistingManualInstallationMatchesAppDir\(\)/);
  assert.match(script, /function ConflictingInstallationAtDirectory\(const TargetDirectory: String\)/);
  assert.match(script, /Continue to replace the launcher, updater helper, and icon in place/);
  assert.doesNotMatch(script, /DirExists\(ExpandConstant\('\{localappdata\}\\Fable Launcher Manual'\)\)/);
  assert.doesNotMatch(script, /(?:AppName|AppVerName|UninstallDisplayName)=.*Manual|\{auto(?:programs|desktop)\}\\Fable Launcher Manual/);
  assert.doesNotMatch(script, /\[UninstallDelete\]/);
  assert.doesNotMatch(script, /com\.fablelauncher\.app_is1.*Uninstall/);
});

test("the simplified Inno helper validates the manual target and orders the update safely", async () => {
  const installation = await read("../src-tauri/src/manual_installation.rs");
  const helper = await read("../src-tauri/src/bin/fable-launcher-updater.rs");
  const mutex = await read("../src-tauri/src/install_mutex.rs");
  assert.match(mutex, /FableLauncherManual/);
  assert.match(mutex, /CreateMutexW/);
  assert.match(mutex, /ERROR_ALREADY_EXISTS/);
  assert.match(installation, /MANUAL_INSTALLATION_ID:\s*&str = "com\.fablelauncher\.app-manual"/);
  assert.match(installation, /registered_nsis_installation_directory/);
  assert.match(installation, /pub fn normalize_windows_path/);
  assert.match(installation, /pub fn same_windows_path/);
  assert.match(helper, /WaitForSingleObject\(launcher\.handle/);
  assert.match(helper, /installer_sha256/);
  assert.match(helper, /installer_size/);
  assert.match(helper, /open_launcher_process/);
  assert.match(helper, /launcher_creation_time/);
  assert.match(helper, /PROCESS_SYNCHRONIZE/);
  assert.match(helper, /launcher_process_handle_waits_for_full_process_exit/);
  assert.match(helper, /launcher_process_wait_timeout_prevents_installation/);
  assert.match(helper, /registered_manual_installation_directory/);
  assert.match(helper, /registered_nsis_installation_directory/);
  assert.match(helper, /validate_staged_installer/);
  assert.match(helper, /LAUNCHER_EXIT_TIMEOUT/);
  assert.match(helper, /INSTALLER_TIMEOUT/);
  assert.match(helper, /request\.installer_path\.file_name\(\)/);
  assert.match(helper, /\/VERYSILENT/);
  assert.match(helper, /\/SUPPRESSMSGBOXES/);
  assert.match(helper, /let mut installer = command\.spawn\(\)/);
  assert.match(helper, /installer\.try_wait\(\)/);
  assert.match(helper, /verify_launcher_binary/);
  assert.match(helper, /notify_failure/);
  assert.match(helper, /fn inno_directory_argument\(target: &Path\)/);
  assert.match(helper, /normalize_windows_path\(target\)/);
  assert.match(helper, /\.arg\(inno_directory_argument\(&self\.target\)\?\)/);
  assert.match(helper, /\.current_dir\(&self\.target\)/);
    assert.doesNotMatch(helper, /format!\("\/DIR=\{\}", self\.target\.display\(\)\)/);
  const sequence = helper.slice(helper.indexOf("fn run_update_sequence"), helper.indexOf("struct SystemUpdateHost"));
  assert.ok(sequence.indexOf("wait_for_launcher_exit") < sequence.indexOf("run_installer"));
  assert.ok(sequence.indexOf("run_installer") < sequence.indexOf("verify_installation"));
  assert.ok(sequence.indexOf("verify_installation") < sequence.indexOf("restart_launcher"));
  assert.match(helper, /installer_failure_prevents_verification_and_restart/);
  assert.match(helper, /installer_timeout_prevents_restart/);
  assert.match(helper, /installer_timeout_kills_process/);
  assert.match(helper, /wait_for_installer_process/);
  assert.match(helper, /invalid_installer_path_is_rejected/);
  assert.match(helper, /invalid_sha256_is_rejected/);
  assert.match(helper, /missing_installed_executable_fails_postflight/);
  assert.match(helper, /unexpected_installed_version_fails_postflight/);
  assert.doesNotMatch(helper, /FORCECLOSEAPPLICATIONS/);
  assert.doesNotMatch(helper, /cmd\.exe|powershell\.exe/);
  assert.doesNotMatch(helper, /TransactionJournal|InstallerHandoffAcceptance|wait_for_startup_confirmation|recovery_required|startup-confirmed/);
});

test("Tauri and manual Inno update routes reject each other's installation identity", async () => {
  const config = await read("../src-tauri/tauri.conf.json");
  const updater = await read("../src-tauri/src/updater.rs");
  const installation = await read("../src-tauri/src/manual_installation.rs");
  const helper = await read("../src-tauri/src/bin/fable-launcher-updater.rs");
  assert.match(config, /"targets":\s*\[\s*"nsis"\s*\]/);
  assert.doesNotMatch(config, /com\.fablelauncher\.app-manual/);
  assert.match(updater, /FABLE_TAURI_UPDATER_ENABLED/);
  assert.match(installation, /MANUAL_INSTALLATION_ID:\s*&str = "com\.fablelauncher\.app-manual"/);
  assert.match(helper, /validate_manual_installation/);
  assert.match(helper, /registered_manual_installation_directory/);
  assert.match(helper, /registered_nsis_installation_directory/);
  assert.match(helper, /DisplayVersion/);
  assert.match(helper, /read_installed_version/);
  assert.doesNotMatch(helper, /join\("Fable Launcher Manual"\)/);
});

test("NSIS release signatures remain isolated to Tauri's updater API", async () => {
  const app = await read("../src/App.tsx");
  const config = await read("../src-tauri/tauri.conf.json");
  const updater = await read("../src-tauri/src/updater.rs");
  const capability = await read("../src-tauri/src/lib.rs");
  assert.match(config, /"targets":\s*\[\s*"nsis"\s*\]/);
  assert.match(updater, /FABLE_TAURI_UPDATER_ENABLED/);
  assert.match(capability, /if updater::enabled\(\)/);
  assert.doesNotMatch(app, /install_ready_update|retry_update_download|install_critical_update/);
  assert.doesNotMatch(capability, /Command::new|std::process::Command/);
  assert.doesNotMatch(app, /checkTauriForUpdates|downloadAndInstall/);
  assert.match(app, /checkAndStartInnoUpdate/);
  assert.doesNotMatch(app, /FABLE_INNO_MANIFEST|verify_update_manifest|replayState/);
});

test("the initial updater check gates startup while manual checks keep the shared coordinator", async () => {
  const startup = await read("../src-tauri/src/startup.rs");
  const app = await read("../src/App.tsx");
  const model = await read("../src/features/startup/model.ts");
  const service = await read("../src/features/updates/inno.ts");
  const native = (await read("../src-tauri/src/github_updater.rs")).replace(/\r\n/g, "\n");
  const helper = await read("../src-tauri/src/bin/fable-launcher-updater.rs");
  const settings = await read("../src/pages/Settings.tsx");
  const screen = await read("../src/components/layout/StartupScreen.tsx");
  const installation = await read("../src-tauri/src/manual_installation.rs");
  assert.match(startup, /get_account_state/);
  assert.match(startup, /validate_startup/);
  assert.doesNotMatch(startup, /installer_handoff|ensure_no_incomplete_transaction|confirm_startup_transaction|installerRecoveryRequired/);
  assert.doesNotMatch(installation, /TransactionJournal|InstallerHandoffAcceptance|startup-confirmed|recovery_required/);
  assert.match(app, /checkAndStartInnoUpdate/);
  assert.match(app, /startupUpdateCheckRef\.current\s*\?\?/);
  assert.match(app, /startupUpdateCheckRef\.current = null/);
  assert.match(app, /status: "checking"/);
  const startupEffect = app.slice(
    app.indexOf("void startStartupAttemptAfterCommit("),
    app.indexOf("if (startupState.status === \"ready\"")
  );
  assert.ok(startupEffect.indexOf("await updateCheck") >= 0);
  assert.ok(startupEffect.indexOf("await updateCheck") < startupEffect.indexOf("runStartupAttempt("));
  assert.match(startupEffect, /shouldBlockLauncherStartupForInnoUpdate\(updateResult\)/);
  assert.match(startupEffect, /updateResult\.status !== "upToDate" && updateResult\.status !== "manualInstallationRequired"/);
  assert.match(app, /listen<InnoUpdateProgress>\("inno-update-progress"/);
  assert.match(app, /updateProgress=\{innoUpdate\}/);
  assert.match(service, /invoke<InnoUpdateProgress>\("check_for_inno_updates"\)/);
  assert.match(service, /if \(checkRequest\) return checkRequest/);
  assert.match(service, /if \(installRequest\) return installRequest/);
  assert.match(app, /!launcherPreferences\.automaticUpdateChecksEnabled/);
  assert.match(app, /window\.setInterval\(checkAutomatically, 6 \* 60 \* 60 \* 1000\)/);
  assert.match(settings, /automaticUpdateChecksEnabled/);
  assert.match(settings, /onCheckInnoUpdates\(\)/);
  assert.doesNotMatch(settings, />[^<\n]*\bInno\b/);
  assert.doesNotMatch(screen, /\bInno\b/);
  const manualCheck = settings.slice(
    settings.indexOf("const checkForLauncherUpdates"),
    settings.indexOf("const chooseDirectory"),
  );
  assert.doesNotMatch(manualCheck, /automaticUpdateChecksEnabled/);
  assert.match(settings, /APP_VERSION\.version/);
  assert.match(settings, /APP_VERSION\.beta/);
  assert.match(settings, /innoUpdate\.message \?\? "You're using the latest version\."/);
  assert.match(settings, /get_application_info/);
  assert.match(settings, /Architecture/);
  assert.match(settings, /Operating system/);
  assert.doesNotMatch(settings, /signed Tauri updater key|Inno channel|Inno updater/i);
  assert.match(native, /if state\.busy/);
  assert.match(native, /pub async fn check_for_inno_updates/);
  assert.match(native, /pub async fn start_inno_update/);
  assert.match(native, /download_file_flushed_and_closed/);
  assert.match(native, /download_size_validated/);
  assert.match(native, /streamed_sha256_verification_passed/);
  assert.match(native, /launch_installer_helper/);
  assert.match(native, /process_creation_time\(std::process::id\(\)\)/);
  assert.match(installation, /pub fn process_creation_time/);
  assert.match(helper, /expected_creation_time/);
  assert.match(helper, /validate_launcher_image/);
  assert.match(helper, /write_launcher_ready_status\(&request\.launcher_ready_path, "ready"\)/);
  assert.match(native, /\.arg\("--installer"\)[\s\S]*?\.arg\("--sha256"\)[\s\S]*?\.arg\("--target"\)/);
  assert.match(native, /\.arg\("--launcher-created"\)[\s\S]*?\.arg\("--launcher-ready"\)/);
  assert.match(native, /launcher_shutdown_initiated/);
  const helperLaunch = native.indexOf("launch_installer_helper(\n        app");
  const appExit = native.indexOf("app.exit(0)", helperLaunch);
  assert.ok(helperLaunch >= 0 && appExit > helperLaunch);
  const helperImplementation = native.slice(native.indexOf("fn launch_installer_helper("));
  const authenticationWait = helperImplementation.indexOf("wait_for_launcher_authentication(");
  const helperReturn = helperImplementation.indexOf("Ok(helper_pid)");
  assert.ok(authenticationWait >= 0 && helperReturn > authenticationWait);
  assert.doesNotMatch(native, /InstallerHandoffAcceptance|wait_for_helper_acceptance|handoff_record_written/);
  assert.match(native, /\.join\("inno-update"\)\.join\("diagnostics"\)/);
  assert.match(screen, /formatDownloadProgress\(updateProgress\.downloadedBytes, updateProgress\.totalBytes\)/);
  assert.match(screen, /Downloading update\.\.\./);
  assert.match(screen, /Verifying update\.\.\./);
  assert.match(screen, /Preparing update\.\.\./);
  assert.match(screen, /Installing update\.\.\./);
  assert.match(screen, /Restarting Fable Launcher\.\.\./);
  assert.doesNotMatch(screen, /bytes downloaded|toLocaleString\(\)/);
  assert.match(screen, /progressValue = updatePercentage \?\? progress/);
  assert.match(screen, /updateProgress\.totalBytes !== null/);
  assert.match(settings, /progress\.totalBytes === null \|\| progress\.percentage === null/);
  assert.match(screen, /aria-valuenow=\{indeterminate \? undefined : Math\.min\(progressValue, 100\)\}/);
  assert.match(screen, /Checking for updates/);
  assert.match(screen, /case "updateAvailable": return updateProgress\.message/);
  assert.match(screen, /updatePercentage === null/);
  assert.match(app, /innoUpdate\.status !== "failed"/);
  assert.match(app, /innoUpdate\.message \?\? "The Fable Launcher update could not be completed\."/);
  assert.match(model, /"checkingUpdates"/);
  assert.match(model, /return stage === "checkingUpdates" \? "Checking for updates\.\.\." : "Starting launcher\.\.\."/);
  assert.doesNotMatch(app, /window\.setInterval\(checkAutomatically, 6 \* 60 \* 60 \* 1000\)[\s\S]*checkTauriForUpdates/);
});

test("updater UI uses product wording and exposes honest download progress", async () => {
  const settings = await read("../src/pages/Settings.tsx");
  const screen = await read("../src/components/layout/StartupScreen.tsx");
  const helper = await read("../src-tauri/src/bin/fable-launcher-updater.rs");
  assert.doesNotMatch(settings, /<[^>]*>[^<]*\bInno\b[^<]*</i);
  assert.doesNotMatch(settings, /signed Tauri updater key/i);
  assert.doesNotMatch(screen.replace(/^import .*$/gm, ""), /\bInno\b/);
  assert.doesNotMatch(helper, /The Inno installer|Inno Setup|manual Inno installation/i);
  assert.match(settings, /App version, build, and update settings/);
  assert.match(settings, /get_application_info/);
  assert.match(screen, /formatDownloadProgress/);
  assert.match(screen, /total === null|formatDownloadProgress\(updateProgress\.downloadedBytes, updateProgress\.totalBytes\)/);
  assert.match(screen, /progressValue = updatePercentage \?\? progress/);
});

test("About manual checks share the startup coordinator and expose updater state", async () => {
  const app = await read("../src/App.tsx");
  const settings = await read("../src/pages/Settings.tsx");
  const service = await read("../src/features/updates/inno.ts");
  assert.match(app, /onCheckInnoUpdates=\{checkAndStartInnoUpdate\}/);
  assert.match(settings, /onCheckInnoUpdates/);
  assert.match(settings, /Check for updates/);
  assert.match(settings, /innoUpdate\.availableVersion/);
  assert.match(service, /if \(checkRequest\) return checkRequest/);
  assert.doesNotMatch(app, /checkTauriForUpdates/);
  assert.match(settings, /innoUpdate\.status === "upToDate"/);
});

test("removed Inno updater is absent while installer identity and build remain", async () => {
  const entry = await read("../src-tauri/src/lib.rs");
  const app = await read("../src/App.tsx");
  const build = await read("../src-tauri/build.rs");
  const cargo = await read("../src-tauri/Cargo.toml");
  const nativeEntry = await read("../src-tauri/src/lib.rs");
  const runner = await read("../scripts/run-tauri.mjs");
  const release = await read("../build-signed-release.cmd");
  const installerBuild = await read("../build-inno-release.cmd");
  const installer = await read("../installer/FableLauncher-Inno.iss");
  assert.doesNotMatch(entry, /(?:mod|pub mod)\s+inno_(?:update|pipeline|manifest|release)|^\s*inno_(?:update|pipeline|manifest|release)::/m);
  assert.match(entry, /github_updater::check_for_inno_updates/);
  assert.match(app, /checkForInnoUpdates\(\)/);
  assert.doesNotMatch(app, /checkInnoUpdate\(|InnoUpdateNotification/);
  assert.doesNotMatch(build, /FABLE_INNO_|inno-production-trust|READ_ONLY_HARNESS/);
  assert.doesNotMatch(nativeEntry, /pub mod authenticode|(?:mod|pub mod)\s+inno_(?:update|pipeline|manifest|release)|^\s*inno_(?:update|pipeline|manifest|release)::/m);
  assert.doesNotMatch(runner, /FABLE_INNO_|configureDevelopmentInno/);
  assert.doesNotMatch(cargo, /ed25519-dalek|serde_json_canonicalizer|argon2|chacha20poly1305|rpassword|zeroize|verifysign/);
  assert.doesNotMatch(release, /FABLE_INNO_MANIFEST|FABLE_INNO_RELEASE_SEQUENCE|FABLE_INNO_ISSUED_AT|FABLE_INNO_EXPIRES_AT|fable-inno-package/);
  assert.doesNotMatch(release, /FABLE_INNO_SIGNTOOL_PATH|FABLE_INNO_CERT_SHA1|FABLE_INNO_EXPECTED_PUBLISHER_SUBJECT|FABLE_INNO_TIMESTAMP_URL|Get-AuthenticodeSignature/);
  assert.match(installerBuild, /set "FABLE_INNO_APP_DIR=%SCRIPT_DIR%src-tauri\\target\\release"/);
  assert.doesNotMatch(installerBuild, /FABLE_INNO_MANIFEST|FABLE_INNO_TRUST|fable-inno-package|fable-inno-key/);
  assert.match(installer, /AppId=\{#ManualAppId\}/);
  assert.match(installer, /#define ManualAppId "com\.fablelauncher\.app-manual"/);
  assert.match(installer, /DefaultDirName=\{localappdata\}\\Fable Launcher Manual/);
});

test("the NSIS updater remains configured independently of the removed Inno updater", async () => {
  const config = await read("../src-tauri/tauri.conf.json");
  const updater = await read("../src-tauri/src/updater.rs");
  const updaterConfig = await read("../src-tauri/src/github_updater.rs");
  assert.match(config, /"targets":\s*\[\s*"nsis"\s*\]/);
  assert.match(updater, /FABLE_TAURI_UPDATER_ENABLED/);
  assert.match(updaterConfig, /pub async fn check_for_inno_updates/);
  assert.match(updaterConfig, /launch_installer_helper/);
});

test("the standalone Inno installer helper has no journal or startup recovery dependencies", async () => {
  const helper = await read("../src-tauri/src/bin/fable-launcher-updater.rs");
  const startup = await read("../src-tauri/src/startup.rs");
  const entry = await read("../src-tauri/src/lib.rs");
  assert.match(helper, /validate_staged_installer/);
  assert.match(helper, /installer_sha256/);
  assert.match(helper, /installer_size/);
  assert.match(helper, /creation_flags\(0x08000000\)/);
  assert.match(helper, /run_update_sequence/);
  assert.match(helper, /verify_installation/);
  assert.match(helper, /restart_launcher/);
  assert.match(helper, /registered_manual_installation_directory/);
  assert.doesNotMatch(helper, /TransactionJournal|InstallerHandoffRecord|InstallerHandoffAcceptance|startup-confirmed|recovery_required|wait_for_startup_confirmation/);
  assert.doesNotMatch(startup, /installerRecoveryRequired|ensure_no_incomplete_transaction|confirm_startup_transaction/);
  assert.doesNotMatch(entry, /mod installer_handoff/);
});
