// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createReleaseConfiguration,
  parseChecksumFile,
  runManualInnoBuilder,
  runInteractiveReleaseBuilder,
  updateAppVersionSource,
} from "../scripts/interactive-release-builder.mjs";

const originalConfig = `export const APP_VERSION = {\n  version: "0.2.8",\n  beta: true,\n} as const;\n\nconst unrelatedVersion = "0.2.8";\n`;

async function withProject(callback) {
  const root = await mkdtemp(join(tmpdir(), "fable-release-builder-"));
  await mkdir(join(root, "src", "config"), { recursive: true });
  await mkdir(join(root, "release"), { recursive: true });
  await writeFile(join(root, "src", "config", "appVersion.ts"), originalConfig);
  try {
    await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function answerWith(values) {
  const answers = [...values];
  return async () => {
    assert.ok(answers.length > 0, "unexpected extra prompt");
    return answers.shift();
  };
}

async function makeFakeInstaller(outputDirectory, installerName, contents = "fake release executable") {
  await mkdir(outputDirectory, { recursive: true });
  const installerPath = join(outputDirectory, installerName);
  const data = Buffer.from(contents);
  await writeFile(installerPath, data);
  const hash = createHash("sha256").update(data).digest("hex");
  await writeFile(`${installerPath}.sha256`, `${hash}  ${installerName}\n`, "ascii");
}

async function hashFile(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

test("Beta and Stable release configurations use the established versioned names", () => {
  assert.deepEqual(createReleaseConfiguration("0.2.9", "1"), {
    version: "0.2.9",
    releaseType: "Beta",
    beta: true,
    releaseDirectory: join("release", "0.2.9 Beta"),
    installerName: "FableLauncher-0.2.9-Beta.exe",
    checksumName: "FableLauncher-0.2.9-Beta.exe.sha256",
  });
  assert.deepEqual(createReleaseConfiguration("1.0.0", "2"), {
    version: "1.0.0",
    releaseType: "Stable",
    beta: false,
    releaseDirectory: join("release", "1.0.0 Stable"),
    installerName: "FableLauncher-1.0.0-Stable.exe",
    checksumName: "FableLauncher-1.0.0-Stable.exe.sha256",
  });
});

test("empty, malformed, and unsafe versions plus invalid release types are rejected", () => {
  for (const version of ["", "0.2", "01.2.3", "0.2.9/other", "v1.0.0"]) {
    assert.throws(() => createReleaseConfiguration(version, "1"), /semantic version/);
  }
  for (const choice of ["", "0", "3", "Beta"]) {
    assert.throws(() => createReleaseConfiguration("0.2.9", choice), /Release type/);
  }
});

test("version mutation changes only the authoritative APP_VERSION fields", () => {
  const updated = updateAppVersionSource(originalConfig, "1.0.0", false);
  assert.match(updated, /version: "1\.0\.0"/);
  assert.match(updated, /beta: false/);
  assert.match(updated, /const unrelatedVersion = "0\.2\.8"/);
});

test("checksum parser enforces the established double-space filename format", () => {
  const hash = "a".repeat(64);
  assert.equal(parseChecksumFile(`${hash}  FableLauncher-0.2.9-Beta.exe\n`, "FableLauncher-0.2.9-Beta.exe"), hash);
  assert.throws(() => parseChecksumFile(`${hash} FableLauncher-0.2.9-Beta.exe\n`, "FableLauncher-0.2.9-Beta.exe"), /invalid format/);
  assert.throws(() => parseChecksumFile(`${hash}  wrong.exe\n`, "FableLauncher-0.2.9-Beta.exe"), /invalid format/);
});

test("Windows invokes the manual builder batch file with its output directory", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "fable release command-"));
  try {
    const outputDirectory = join(root, "release", "staging output");
    await mkdir(join(root, "release"), { recursive: true });
    await writeFile(join(root, "build-inno-release.cmd"), [
      "@echo off",
      "if not defined FABLE_INNO_RELEASE_OUTPUT_DIR exit /b 31",
      'if not exist "%FABLE_INNO_RELEASE_OUTPUT_DIR%" mkdir "%FABLE_INNO_RELEASE_OUTPUT_DIR%"',
      'echo invoked>"%FABLE_INNO_RELEASE_OUTPUT_DIR%\\invoked.txt"',
      "exit /b 0",
      "",
    ].join("\r\n"), "ascii");
    await runManualInnoBuilder(root, outputDirectory);
    assert.equal(await readFile(join(outputDirectory, "invoked.txt"), "utf8"), "invoked\r\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows propagates manual builder batch failure codes", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "fable release failure-"));
  try {
    await writeFile(join(root, "build-inno-release.cmd"), "@echo off\r\nexit /b 31\r\n", "ascii");
    await assert.rejects(runManualInnoBuilder(root, join(root, "release output")), (error) => error.exitCode === 31);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release entry point is interactive while the signed NSIS entry point remains separate", async () => {
  const wrapper = await readFile(new URL("../build-release.cmd", import.meta.url), "utf8");
  const signedRelease = await readFile(new URL("../build-signed-release.cmd", import.meta.url), "utf8");
  assert.match(wrapper, /pushd "%~dp0"/i);
  assert.match(wrapper, /set "RUSTUP_TOOLCHAIN=1\.100\.0"/i);
  assert.match(wrapper, /rustc --version/i);
  assert.match(wrapper, /cargo --version/i);
  assert.match(wrapper, /interactive-release-builder\.mjs/);
  assert.match(wrapper, /pause/i);
  assert.match(wrapper, /RELEASE_EXIT_CODE=%ERRORLEVEL%/);
  assert.match(signedRelease, /FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH/);
  assert.match(signedRelease, /npm run tauri build -- --bundles nsis --features custom-protocol/);
});

test("invalid prompt values retry and cancellation leaves version configuration unchanged", async () => {
  await withProject(async (root) => {
    const result = await runInteractiveReleaseBuilder({
      root,
      ask: answerWith(["", "0.2", "0.2.9", "3", "2", "N"]),
      write() {},
      preflight() { assert.fail("Cancelled flow must not run build preflight."); },
    });
    assert.equal(result.status, "cancelled");
    assert.equal(await readFile(join(root, "src", "config", "appVersion.ts"), "utf8"), originalConfig);
  });
});

test("existing release directory requires overwrite confirmation and preserves artifacts on N", async () => {
  await withProject(async (root) => {
    const releaseDirectory = join(root, "release", "0.2.9 Beta");
    await mkdir(releaseDirectory);
    await writeFile(join(releaseDirectory, "keep.txt"), "keep");
    let buildCount = 0;
    const result = await runInteractiveReleaseBuilder({
      root,
      ask: answerWith(["0.2.9", "1", "Y", "N"]),
      write() {},
      preflight() { assert.fail("Overwrite cancellation must happen before preflight."); },
      buildInno() { buildCount += 1; },
    });
    assert.equal(result.status, "cancelled");
    assert.equal(buildCount, 0);
    assert.equal(await readFile(join(releaseDirectory, "keep.txt"), "utf8"), "keep");
    assert.equal(await readFile(join(root, "src", "config", "appVersion.ts"), "utf8"), originalConfig);
  });
});

test("build failure is propagated and does not report release success", async () => {
  await withProject(async (root) => {
    const failure = Object.assign(new Error("simulated compiler failure"), { exitCode: 23 });
    await assert.rejects(runInteractiveReleaseBuilder({
      root,
      ask: answerWith(["1.2.3", "2", "Y"]),
      write() {},
      preflight() {},
      syncVersions() {},
      buildInno() { throw failure; },
      hashFile,
    }), (error) => error === failure);
    const updated = await readFile(join(root, "src", "config", "appVersion.ts"), "utf8");
    assert.match(updated, /version: "1\.2\.3"/);
    assert.match(updated, /beta: false/);
    assert.equal(await readFile(join(root, "release", "1.2.3 Stable", "FableLauncher-1.2.3-Stable.exe"), "utf8").catch(() => null), null);
  });
});

test("missing build tools fail before application version metadata is changed", async () => {
  await withProject(async (root) => {
    const failure = new Error("ISCC.exe was not found.");
    await assert.rejects(runInteractiveReleaseBuilder({
      root,
      ask: answerWith(["1.2.3", "2", "Y"]),
      write() {},
      preflight() { throw failure; },
    }), (error) => error === failure);
    assert.equal(await readFile(join(root, "src", "config", "appVersion.ts"), "utf8"), originalConfig);
  });
});

test("successful build installs the manual installer and checksum, preserving unrelated files", async () => {
  await withProject(async (root) => {
    const releaseDirectory = join(root, "release", "0.2.9 Beta");
    await mkdir(releaseDirectory);
    await writeFile(join(releaseDirectory, "notes.txt"), "preserve me");
    const result = await runInteractiveReleaseBuilder({
      root,
      ask: answerWith(["0.2.9", "1", "Y", "Y"]),
      write() {},
      preflight() {},
      syncVersions() {},
      buildInno: async (_root, outputDirectory) => {
        await makeFakeInstaller(outputDirectory, "FableLauncher-0.2.9-Beta.exe");
      },
      hashFile,
    });
    assert.equal(result.status, "success");
    assert.equal(result.sha256, await hashFile(result.installerPath));
    assert.equal(await readFile(result.checksumPath, "utf8"), `${result.sha256}  FableLauncher-0.2.9-Beta.exe\n`);
    assert.equal(await readFile(join(releaseDirectory, "notes.txt"), "utf8"), "preserve me");
    assert.equal(await readFile(join(root, "src", "config", "appVersion.ts"), "utf8").then((source) => /beta: true/.test(source)), true);
  });
});

test("checksum mismatch rolls back existing installer and checksum", async () => {
  await withProject(async (root) => {
    const releaseDirectory = join(root, "release", "0.2.9 Beta");
    await mkdir(releaseDirectory);
    const installerPath = join(releaseDirectory, "FableLauncher-0.2.9-Beta.exe");
    const oldData = Buffer.from("old verified installer");
    const oldHash = createHash("sha256").update(oldData).digest("hex");
    await writeFile(installerPath, oldData);
    await writeFile(`${installerPath}.sha256`, `${oldHash}  FableLauncher-0.2.9-Beta.exe\n`, "ascii");

    await assert.rejects(runInteractiveReleaseBuilder({
      root,
      ask: answerWith(["0.2.9", "1", "Y", "Y"]),
      write() {},
      preflight() {},
      syncVersions() {},
      buildInno: async (_root, outputDirectory) => {
        await makeFakeInstaller(outputDirectory, "FableLauncher-0.2.9-Beta.exe", "new but mismatched installer");
        await writeFile(join(outputDirectory, "FableLauncher-0.2.9-Beta.exe.sha256"), `${"0".repeat(64)}  FableLauncher-0.2.9-Beta.exe\n`, "ascii");
      },
      hashFile,
    }), /does not match/);
    assert.deepEqual(await readFile(installerPath), oldData);
    assert.equal((await readFile(`${installerPath}.sha256`, "utf8")).startsWith(oldHash), true);
  });
});
