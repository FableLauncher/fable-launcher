// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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

function makeFakeWindowsPe() {
  const executable = Buffer.alloc(90);
  executable.write("MZ", 0, "ascii");
  executable.writeUInt32LE(64, 0x3c);
  executable.write("PE\0\0", 64, "binary");
  executable.writeUInt16LE(0x8664, 68);
  executable.writeUInt16LE(0x20b, 88);
  return executable;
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

test("manual release builder runs frontend, Rust, and ISCC directly with updater disabled", async () => {
  await withProject(async (root) => {
    const outputDirectory = join(root, "release", "staging output");
    const iconPath = join(root, "src-tauri", "icons", "icon.ico");
    const commands = [];
    const npmBuild = process.platform === "win32"
      ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm run build"]]
      : ["npm", ["run", "build"]];
    await mkdir(join(root, "src-tauri", "icons"), { recursive: true });
    await writeFile(iconPath, "test icon");
    await mkdir(join(root, "installer"), { recursive: true });
    await writeFile(join(root, "installer", "FableLauncher-Inno.iss"), "[Setup]\n");

    await runManualInnoBuilder(root, outputDirectory, {
      version: "0.2.9",
      releaseType: "Beta",
      beta: true,
      releaseDirectory: join("release", "0.2.9 Beta"),
      installerName: "FableLauncher-0.2.9-Beta.exe",
      checksumName: "FableLauncher-0.2.9-Beta.exe.sha256",
    }, {
      isccPath: "ISCC.exe",
      execute: async (executable, args, options) => {
        commands.push({ executable, args, options });
        if (executable === "ISCC.exe") {
          await mkdir(outputDirectory, { recursive: true });
          await writeFile(join(outputDirectory, "FableLauncher-0.2.9-Beta.exe"), makeFakeWindowsPe());
        }
      },
      hashFile,
    });

    assert.deepEqual(commands.map(({ executable, args }) => [executable, args]), [
      npmBuild,
      ["cargo", ["build", "--manifest-path", join(root, "src-tauri", "Cargo.toml"), "--release", "--features", "custom-protocol", "--bin", "fable-launcher"]],
      ["cargo", ["build", "--manifest-path", join(root, "src-tauri", "Cargo.toml"), "--release", "--bin", "fable-launcher-updater"]],
      ["ISCC.exe", [
        "/Qp",
        "/DAppVersion=0.2.9",
        "/DAppChannel=beta",
        "/DAppBuildType=Beta",
        "/DAppInstallerBaseFilename=FableLauncher-0.2.9-Beta",
        `/O${outputDirectory}`,
        join(root, "installer", "FableLauncher-Inno.iss"),
      ]],
    ]);
    assert.equal(commands[0].options.shell, undefined);
    assert.equal(commands[1].options.env.FABLE_TAURI_UPDATER_ENABLED, "0");
    assert.equal(commands[2].options.env.FABLE_TAURI_UPDATER_ENABLED, "0");
    assert.equal(commands[3].options.env.FABLE_INNO_APP_DIR, join(root, "src-tauri", "target", "release"));
    assert.equal(commands[3].options.env.FABLE_PROJECT_ROOT, root);
    assert.equal(await readFile(join(root, "src-tauri", "target", "release", "resources", "icon.ico"), "utf8"), "test icon");
    assert.equal(await readFile(join(outputDirectory, "FableLauncher-0.2.9-Beta.exe.sha256"), "utf8"), `${await hashFile(join(outputDirectory, "FableLauncher-0.2.9-Beta.exe"))}  FableLauncher-0.2.9-Beta.exe\n`);
  });
});

test("manual release builder rejects a non-PE installer before writing a checksum", async () => {
  await withProject(async (root) => {
    const outputDirectory = join(root, "release", "staging output");
    const configuration = {
      version: "0.2.9",
      releaseType: "Beta",
      beta: true,
      releaseDirectory: join("release", "0.2.9 Beta"),
      installerName: "FableLauncher-0.2.9-Beta.exe",
      checksumName: "FableLauncher-0.2.9-Beta.exe.sha256",
    };
    await mkdir(join(root, "src-tauri", "icons"), { recursive: true });
    await writeFile(join(root, "src-tauri", "icons", "icon.ico"), "test icon");
    await mkdir(join(root, "installer"), { recursive: true });
    await writeFile(join(root, "installer", "FableLauncher-Inno.iss"), "[Setup]\n");

    await assert.rejects(runManualInnoBuilder(root, outputDirectory, configuration, {
      isccPath: "ISCC.exe",
      execute: async (executable) => {
        if (executable === "ISCC.exe") {
          await mkdir(outputDirectory, { recursive: true });
          await writeFile(join(outputDirectory, configuration.installerName), "not a Windows executable");
        }
      },
      hashFile,
    }), /valid Windows PE executable/);
    assert.equal(existsSync(join(outputDirectory, configuration.checksumName)), false);
  });
});

test("the interactive build-release command is the sole manual release entry point", async () => {
  const wrapper = await readFile(new URL("../build-release.cmd", import.meta.url), "utf8");
  const releaseBuilder = await readFile(new URL("../scripts/interactive-release-builder.mjs", import.meta.url), "utf8");
  assert.match(wrapper, /pushd "%~dp0"/i);
  assert.match(wrapper, /set "RUSTUP_TOOLCHAIN=1\.100\.0"/i);
  assert.match(wrapper, /rustc --version/i);
  assert.match(wrapper, /cargo --version/i);
  assert.match(wrapper, /interactive-release-builder\.mjs/);
  assert.match(wrapper, /pause/i);
  assert.match(wrapper, /RELEASE_EXIT_CODE=%ERRORLEVEL%/);
  assert.doesNotMatch(releaseBuilder, /build-(?:inno|signed)-release\.cmd/);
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
