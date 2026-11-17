// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const versionHelper = join(projectRoot, "scripts", "extract-app-version.mjs");
const innoCompiler = [
  process.env.ISCC_PATH,
  process.env.ISCC,
  "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
  "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
].filter(Boolean).find((candidate) => existsSync(candidate));

async function writeAt(root, relativePath, contents = "") {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  return path;
}

test("version extraction strips a BOM and validates SemVer and channel values", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-version-extraction-"));
  try {
    await writeAt(root, "src/config/appVersion.ts", "\uFEFFexport const APP_VERSION = { version: \"1.2.3-rc.2+build.7\", beta: false } as const;\n");
    const version = spawnSync(process.execPath, [versionHelper, "version"], { cwd: root, encoding: "utf8" });
    const channel = spawnSync(process.execPath, [versionHelper, "channel"], { cwd: root, encoding: "utf8" });
    const valid = spawnSync(process.execPath, [versionHelper, "validate-version", version.stdout], { cwd: root, encoding: "utf8" });
    const invalid = spawnSync(process.execPath, [versionHelper, "validate-version", "01.2.3"], { cwd: root, encoding: "utf8" });
    assert.equal(version.status, 0);
    assert.equal(version.stdout, "1.2.3-rc.2+build.7");
    assert.equal(channel.status, 0);
    assert.equal(channel.stdout, "stable");
    assert.equal(valid.status, 0);
    assert.equal(invalid.status, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("standalone Inno builder only builds an installer and refuses existing output", async () => {
  const script = (await readFile(join(projectRoot, "build-inno-release.cmd"), "utf8"))
    .replace(/\r\n/g, "\n");
  const installer = await readFile(join(projectRoot, "installer/FableLauncher-Inno.iss"), "utf8");
  assert.match(script, /Output directory already exists; inspect it before building/);
  assert.match(script, /if defined FABLE_INNO_RELEASE_OUTPUT_DIR call :resolve_release_output_dir/);
  assert.match(script, /FABLE_INNO_RELEASE_ROOT/);
  assert.match(script, /:resolve_release_output_dir[\s\S]*?for %%D in \("%FABLE_INNO_RELEASE_OUTPUT_DIR%"\) do set "OUTPUT_DIR=%%~fD"/);
  assert.match(script, /\$target\.StartsWith\(\$root, \[StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(script, /cargo build[^\n]*--bin fable-launcher-updater/);
  assert.match(installer, /OutputBaseFilename=\{#AppInstallerBaseFilename\}/);
    assert.match(script, /set "FABLE_INNO_APP_DIR=%SCRIPT_DIR%src-tauri\\target\\release"/);
  assert.match(script, /FABLE_TAURI_UPDATER_ENABLED=0/);
  assert.doesNotMatch(script, /FABLE_INNO_MANIFEST|FABLE_INNO_TRUST|FABLE_INNO_RELEASE_(?:SEQUENCE|SIGNATURE)|fable-inno-package|fable-inno-key|manifest\.json/i);
  assert.match(script, /call :verify_installer/);
  assert.match(script, /FABLE_RELEASE_SHA_PATH/);
  assert.match(script, /WriteAllText\(\$env:FABLE_RELEASE_SHA_PATH/);
  assert.match(script, /FINAL_INSTALLER%\.sha256/);
});

test("ISCC emits the expected extensionless-base filename in an overridden output directory", {
  skip: process.platform !== "win32" || !innoCompiler,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "Fable ISCC filename smoke "));
  const outputDirectory = join(root, "expected output directory");
  const baseFilename = "FableLauncher-0.2.2-Beta";
  const payloadPath = join(root, "payload.txt");
  const scriptPath = join(root, "filename-smoke.iss");
  try {
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(payloadPath, "ISCC filename smoke test payload\n");
    await writeFile(
      scriptPath,
      [
        "[Setup]",
        "AppId=FableLauncherInnoFilenameSmoke",
        "AppName=Fable Launcher ISCC Filename Smoke",
        "AppVersion=0.2.2",
        "DefaultDirName={tmp}\\FableLauncherInnoFilenameSmoke",
        "Uninstallable=no",
        "OutputDir=legacy-output-must-not-be-used",
        "OutputBaseFilename={#AppInstallerBaseFilename}",
        "",
        "[Files]",
        `Source: \"${payloadPath}\"; DestDir: \"{app}\"; Flags: ignoreversion`,
        "",
      ].join("\r\n"),
    );
    const result = spawnSync(
      innoCompiler,
      ["/Qp", `/DAppInstallerBaseFilename=${baseFilename}`, `/O${outputDirectory}`, scriptPath],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const installerPath = join(outputDirectory, `${baseFilename}.exe`);
    assert.ok(existsSync(installerPath), `Expected ISCC output at ${installerPath}`);
    assert.deepEqual(await readdir(outputDirectory), [`${baseFilename}.exe`]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Inno installation identity and NSIS updater configuration remain separate", async () => {
  const installer = await readFile(join(projectRoot, "installer/FableLauncher-Inno.iss"), "utf8");
  const tauri = await readFile(join(projectRoot, "src-tauri/tauri.conf.json"), "utf8");
  const updater = await readFile(join(projectRoot, "src-tauri/src/updater.rs"), "utf8");
  assert.match(installer, /#define ManualAppId "com\.fablelauncher\.app-manual"/);
  assert.match(installer, /#define AppPublisher "Wisp Studios"/);
  assert.match(installer, /AppId=\{#ManualAppId\}/);
  assert.match(installer, /DefaultDirName=\{localappdata\}\\Fable Launcher Manual/);
  assert.match(installer, /#define AppBinaryDir GetEnv\("FABLE_INNO_APP_DIR"\)/);
  assert.match(installer, /Source: "\{#AppBinaryDir\}\\fable-launcher-updater\.exe"/);
  assert.match(installer, /UninstallDisplayIcon=\{app\}\\resources\\icon\.ico/);
  assert.match(installer, /Source: "\.\.\\src-tauri\\icons\\128x128\.png"; DestName: "fable-installer-logo\.png"; Flags: dontcopy/);
  assert.match(installer, /CustomLogo\.PngImage\.LoadFromFile\(ExpandConstant\('\{tmp\}\\fable-installer-logo\.png'\)\)/);
  assert.match(tauri, /"targets":\s*\[\s*"nsis"\s*\]/);
  assert.match(updater, /FABLE_TAURI_UPDATER_ENABLED/);
  assert.match(installer, /DisableWelcomePage=yes/);
  assert.match(installer, /DisableDirPage=yes/);
  assert.match(installer, /WizardForm\.Width := ScaleX\(475\)/);
  assert.match(installer, /WizardForm\.Height := ScaleY\(190\)/);
  assert.match(installer, /WizardForm\.OnActivate := @WizardFormActivate/);
  assert.match(installer, /PostMessage\(WizardForm\.NextButton\.Handle, BM_CLICK/);
  assert.doesNotMatch(installer, /SendMessage\(WizardForm\.NextButton\.Handle/);
  assert.doesNotMatch(installer, /function ShouldSkipPage/);
  assert.match(installer, /Installing, please wait\.\.\./);
  assert.doesNotMatch(installer, /Tasks:/);
  assert.doesNotMatch(installer, /Continue with a separate installation/);
  assert.match(installer, /Name: "\{autodesktop\}\\\{#AppName\}"/);
  assert.match(installer, /Name: "\{autoprograms\}\\\{#AppName\}"/);
});
