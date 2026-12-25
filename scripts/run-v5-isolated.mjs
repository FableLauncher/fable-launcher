// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") {
  throw new Error("The isolated WebView2 hibernation runner is Windows-only.");
}

const rootDirectory = resolve(fileURLToPath(new URL("..", import.meta.url)));
const temporaryDirectory = await realpath(tmpdir());
const protectedRoot = resolve("C:\\MinecraftLauncher");
const isWithin = (parent, child) => {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath === ""
    || (relativePath !== ".."
      && !relativePath.startsWith(`..${sep}`)
      && !isAbsolute(relativePath));
};

if (isWithin(protectedRoot, temporaryDirectory) || isWithin(rootDirectory, temporaryDirectory)) {
  throw new Error("The system temporary directory overlaps a protected Fable path.");
}

const existingLauncher = spawnSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "$existing = Get-Process -Name 'fable-launcher' -ErrorAction SilentlyContinue; if ($existing) { Write-Output 'running'; exit 3 }; exit 0",
  ],
  { encoding: "utf8", windowsHide: true },
);
if (existingLauncher.error) {
  throw new Error(`Unable to verify that no Fable Launcher process is running: ${existingLauncher.error.message}`);
}
if (existingLauncher.status === 3) {
  throw new Error("Close all running Fable Launcher processes manually before starting the isolated hibernation test.");
}
if (existingLauncher.status !== 0) {
  throw new Error(
    `Unable to verify that no Fable Launcher process is running: ${existingLauncher.stderr.trim() || `PowerShell exited with status ${existingLauncher.status}.`}`,
  );
}

const testRoot = await mkdtemp(join(temporaryDirectory, "fable-v5-isolated-"));
const canonicalTestRoot = await realpath(testRoot);
if (!isWithin(temporaryDirectory, canonicalTestRoot) || isWithin(protectedRoot, canonicalTestRoot)) {
  await rm(canonicalTestRoot, { recursive: true, force: true });
  throw new Error("The isolated test root failed path-protection checks.");
}

const testId = randomUUID().replaceAll("-", "");
const appIdentifier = `com.fablelauncher.v5test.${testId}`;
const configPath = join(canonicalTestRoot, "tauri-isolated.json");
const config = {
  identifier: appIdentifier,
  app: {
    appDirectoriesOverride: canonicalTestRoot,
  },
};

const environment = { ...process.env };
environment.FABLE_V5_ISOLATED_TEST = "1";
environment.FABLE_V5_HIBERNATION = "1";
environment.FABLE_V5_TEST_ID = testId;
environment.FABLE_V5_TEST_ROOT = canonicalTestRoot;
environment.VITE_FABLE_ISOLATED_TEST = "1";
environment.FABLE_TAURI_UPDATER_ENABLED = "0";
environment.TAURI_SIGNING_PRIVATE_KEY = "";
delete environment.FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH;

console.info("Starting the isolated Fable V5 hibernation test.");
console.info(`Temporary app-data root: ${canonicalTestRoot}`);
console.info(`Temporary single-instance identifier: ${appIdentifier}`);

let exitCode = 1;
try {
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const launcher = spawn(
    process.execPath,
    [
      join(rootDirectory, "scripts", "run-tauri.mjs"),
      "dev",
      "--config",
      configPath,
    ],
    {
      cwd: rootDirectory,
      env: environment,
      stdio: "inherit",
      windowsHide: false,
    },
  );
  exitCode = await new Promise((resolveExit) => {
    launcher.once("error", (error) => {
      console.error("Unable to start the isolated Tauri development app.", error);
      resolveExit(1);
    });
    launcher.once("exit", (code) => resolveExit(code ?? 1));
  });
} finally {
  try {
    await rm(canonicalTestRoot, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 500,
    });
    console.info("Removed the disposable isolated Fable test root.");
  } catch (error) {
    console.error(`Unable to remove the disposable isolated Fable test root: ${canonicalTestRoot}`, error);
    exitCode = 1;
  }
}

process.exitCode = exitCode;
