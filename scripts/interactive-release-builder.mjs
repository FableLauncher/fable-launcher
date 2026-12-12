// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { copyFile, lstat, mkdir, open, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { isValidAppVersion } from "./sync-app-version.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
const versionConfigPath = join("src", "config", "appVersion.ts");

export function createReleaseConfiguration(versionValue, releaseChoice) {
  const version = typeof versionValue === "string" ? versionValue.trim() : "";
  if (!isValidAppVersion(version)) {
    throw new Error("Enter a valid semantic version, such as 0.2.9 or 1.0.0.");
  }

  const releaseTypes = {
    "1": { name: "Beta", beta: true },
    "2": { name: "Stable", beta: false },
  };
  const release = releaseTypes[releaseChoice];
  if (!release) throw new Error("Release type must be 1 (Beta) or 2 (Stable).");

  const installerName = `FableLauncher-${version}-${release.name}.exe`;
  return {
    version,
    releaseType: release.name,
    beta: release.beta,
    releaseDirectory: join("release", `${version} ${release.name}`),
    installerName,
    checksumName: `${installerName}.sha256`,
  };
}

function propertyName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

export function updateAppVersionSource(source, version, beta) {
  if (!isValidAppVersion(version)) throw new Error("Application version is not a valid semantic version.");
  const sourceFile = ts.createSourceFile("appVersion.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (sourceFile.parseDiagnostics.length > 0) throw new Error("Unable to parse src/config/appVersion.ts.");

  const declarations = sourceFile.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .filter((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === "APP_VERSION");
  if (declarations.length !== 1) throw new Error("Expected exactly one APP_VERSION declaration.");
  const assertion = declarations[0].initializer;
  if (!assertion || !ts.isAsExpression(assertion) || !ts.isObjectLiteralExpression(assertion.expression)) {
    throw new Error('APP_VERSION must be an "as const" object literal.');
  }

  const versionProperties = assertion.expression.properties.filter((property) =>
    ts.isPropertyAssignment(property) && propertyName(property.name) === "version",
  );
  const betaProperties = assertion.expression.properties.filter((property) =>
    ts.isPropertyAssignment(property) && propertyName(property.name) === "beta",
  );
  if (
    versionProperties.length !== 1
    || !ts.isStringLiteral(versionProperties[0].initializer)
    || betaProperties.length !== 1
    || ![ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(betaProperties[0].initializer.kind)
  ) {
    throw new Error("APP_VERSION must contain one string version and one boolean beta property.");
  }

  const replacements = [
    { node: versionProperties[0].initializer, text: JSON.stringify(version) },
    { node: betaProperties[0].initializer, text: beta ? "true" : "false" },
  ].filter(({ node, text }) => node.getText(sourceFile) !== text)
    .map(({ node, text }) => ({ start: node.getStart(sourceFile), end: node.getEnd(), text }))
    .sort((left, right) => right.start - left.start);

  let updated = source;
  for (const replacement of replacements) {
    updated = `${updated.slice(0, replacement.start)}${replacement.text}${updated.slice(replacement.end)}`;
  }
  return updated;
}

export function parseChecksumFile(contents, expectedFilename) {
  const match = /^([0-9a-f]{64})  ([^\r\n]+)\r?\n?$/i.exec(contents);
  if (!match || match[2] !== expectedFilename) {
    throw new Error("The installer checksum file has an invalid format or filename.");
  }
  return match[1].toLowerCase();
}

async function askYesNo(ask, write, prompt) {
  while (true) {
    const answer = (await ask(prompt)).trim().toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    write("Enter Y or N.");
  }
}

async function askForConfiguration(ask, write) {
  write("Enter release version:");
  let version = "";
  while (!isValidAppVersion(version)) {
    const answer = (await ask("Version: ")).trim();
    if (isValidAppVersion(answer)) version = answer;
    else write("ERROR: Enter a valid semantic version, such as 0.2.9 or 1.0.0.");
  }

  write("Select release type:");
  write("");
  write("1. Beta");
  write("2. Stable");
  let releaseChoice = "";
  while (releaseChoice !== "1" && releaseChoice !== "2") {
    releaseChoice = (await ask("Enter choice (1/2): ")).trim();
    if (releaseChoice !== "1" && releaseChoice !== "2") write("ERROR: Choose 1 for Beta or 2 for Stable.");
  }
  return createReleaseConfiguration(version, releaseChoice);
}

function relativeWindowsPath(root, path) {
  return relative(root, path).split(sep).join("\\");
}

function commandAvailable(command) {
  const result = spawnSync("where.exe", [command], { stdio: "ignore" });
  return !result.error && result.status === 0;
}

function findInnoCompiler() {
  const candidates = [
    process.env.ISCC_PATH,
    process.env.ISCC,
    ...(process.env.ProgramFiles ? [join(process.env.ProgramFiles, "Inno Setup 6", "ISCC.exe")] : []),
    process.env["ProgramFiles(x86)"] ? join(process.env["ProgramFiles(x86)"], "Inno Setup 6", "ISCC.exe") : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (lstatSync(candidate).isFile()) return candidate;
    } catch {
      // Check the remaining configured locations and PATH.
    }
  }

  const foundOnPath = spawnSync("where.exe", ["ISCC.exe"], { encoding: "utf8" });
  if (!foundOnPath.error && foundOnPath.status === 0) {
    const pathCandidate = foundOnPath.stdout.split(/\r?\n/).map((candidate) => candidate.trim()).find(Boolean);
    if (pathCandidate) return pathCandidate;
  }
  throw new Error("Inno Setup 6 compiler ISCC.exe was not found.");
}

function ensureBuildTools() {
  for (const command of ["node", "npm", "cargo", "powershell"]) {
    if (!commandAvailable(command)) throw new Error(`Required build tool was not found: ${command}.`);
  }
  return findInnoCompiler();
}

function runCommand(executable, args, options, failureMessage) {
  const result = spawnSync(executable, args, options);
  if (result.error) throw new Error(`${failureMessage}: ${result.error.message}`);
  if (result.status !== 0) {
    const error = new Error(`${failureMessage} (exit code ${result.status ?? 1}).`);
    error.exitCode = result.status ?? 1;
    throw error;
  }
}

async function syncVersionMetadata(root) {
  runCommand(process.execPath, [join(root, "scripts", "sync-app-version.mjs")], {
    cwd: root,
    stdio: "inherit",
  }, "Version metadata synchronization failed");
}

function isValidWindowsPe(dosHeader, peHeader, fileSize, peOffset) {
  if (fileSize < 90 || fileSize > 512 * 1024 * 1024) return false;
  if (dosHeader.length < 64 || dosHeader.toString("ascii", 0, 2) !== "MZ") return false;
  if (peOffset < 64 || peOffset + 26 > fileSize || peHeader.length < 26) return false;
  if (peHeader.toString("binary", 0, 4) !== "PE\0\0") return false;

  const machine = peHeader.readUInt16LE(4);
  const optionalHeaderMagic = peHeader.readUInt16LE(24);
  return (machine === 0x014c && optionalHeaderMagic === 0x010b)
    || (machine === 0x8664 && optionalHeaderMagic === 0x020b);
}

export async function runManualInnoBuilder(
  root,
  outputDirectory,
  configuration,
  { isccPath = findInnoCompiler(), execute = runCommand, hashFile = hashFileWithPowerShell } = {},
) {
  const binaryDirectory = join(root, "src-tauri", "target", "release");
  const buildEnvironment = { ...process.env, FABLE_TAURI_UPDATER_ENABLED: "0" };
  const npmBuild = process.platform === "win32"
    ? { executable: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", "npm run build"] }
    : { executable: "npm", args: ["run", "build"] };
  await execute(npmBuild.executable, npmBuild.args, {
    cwd: root,
    stdio: "inherit",
    env: buildEnvironment,
  }, "Frontend production build failed");
  await execute("cargo", [
    "build",
    "--manifest-path",
    join(root, "src-tauri", "Cargo.toml"),
    "--release",
    "--features",
    "custom-protocol",
    "--bin",
    "fable-launcher",
  ], {
    cwd: root,
    stdio: "inherit",
    env: buildEnvironment,
  }, "Rust launcher build failed");
  await execute("cargo", [
    "build",
    "--manifest-path",
    join(root, "src-tauri", "Cargo.toml"),
    "--release",
    "--bin",
    "fable-launcher-updater",
  ], {
    cwd: root,
    stdio: "inherit",
    env: buildEnvironment,
  }, "Rust updater build failed");

  const resourcesDirectory = join(binaryDirectory, "resources");
  await mkdir(resourcesDirectory, { recursive: true });
  await copyFile(
    join(root, "src-tauri", "icons", "icon.ico"),
    join(resourcesDirectory, "icon.ico"),
  );
  await mkdir(outputDirectory, { recursive: true });
  const installerBaseFilename = configuration.installerName.replace(/\.exe$/i, "");
  await execute(isccPath, [
    "/Qp",
    `/DAppVersion=${configuration.version}`,
    `/DAppChannel=${configuration.beta ? "beta" : "stable"}`,
    `/DAppBuildType=${configuration.releaseType}`,
    `/DAppInstallerBaseFilename=${installerBaseFilename}`,
    `/O${outputDirectory}`,
    join(root, "installer", "FableLauncher-Inno.iss"),
  ], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      FABLE_INNO_APP_DIR: binaryDirectory,
      FABLE_PROJECT_ROOT: root,
    },
  }, "Inno Setup compiler failed");

  const installerPath = join(outputDirectory, configuration.installerName);
  if (await pathKind(installerPath) !== "file") throw new Error("Inno Setup did not produce the expected installer.");
  const installerInfo = await lstat(installerPath);
  const installerFile = await open(installerPath, "r");
  let validInstaller;
  try {
    const dosHeader = Buffer.alloc(64);
    const { bytesRead: dosBytesRead } = await installerFile.read(dosHeader, 0, dosHeader.length, 0);
    if (dosBytesRead === dosHeader.length) {
      const peOffset = dosHeader.readUInt32LE(0x3c);
      if (peOffset >= 64 && peOffset + 26 <= installerInfo.size) {
        const peHeader = Buffer.alloc(26);
        const { bytesRead } = await installerFile.read(peHeader, 0, peHeader.length, peOffset);
        validInstaller = isValidWindowsPe(dosHeader, peHeader.subarray(0, bytesRead), installerInfo.size, peOffset);
      }
    }
  } finally {
    await installerFile.close();
  }
  if (!validInstaller) throw new Error("Inno Setup did not produce a valid Windows PE executable.");
  const checksum = await hashFile(installerPath);
  await writeFile(`${installerPath}.sha256`, `${checksum}  ${configuration.installerName}\n`, "ascii");
}

async function hashFileWithPowerShell(filePath) {
  const result = spawnSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "(Get-FileHash -LiteralPath $env:FABLE_RELEASE_HASH_PATH -Algorithm SHA256).Hash.ToLowerInvariant()",
  ], {
    encoding: "utf8",
    env: { ...process.env, FABLE_RELEASE_HASH_PATH: filePath },
  });
  if (result.error) throw new Error(`Unable to start PowerShell checksum verification: ${result.error.message}`);
  if (result.status !== 0) throw new Error("PowerShell failed to calculate the installer SHA-256 checksum.");
  const hash = result.stdout.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("PowerShell returned an invalid SHA-256 checksum.");
  return hash;
}

async function pathKind(path) {
  try {
    const info = await lstat(path);
    if (info.isDirectory()) return "directory";
    if (info.isFile()) return "file";
    return "other";
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function ensureReleaseDestination(root, configuration, ask, write) {
  const releaseRoot = resolve(root, "release");
  const releaseDirectory = resolve(root, configuration.releaseDirectory);
  if (!releaseDirectory.startsWith(`${releaseRoot}${sep}`)) {
    throw new Error("The release destination must remain inside the project release directory.");
  }
  const directoryKind = await pathKind(releaseDirectory);
  if (directoryKind && directoryKind !== "directory") {
    throw new Error(`Release destination is not a directory: ${configuration.releaseDirectory}`);
  }

  const installerPath = join(releaseDirectory, configuration.installerName);
  const checksumPath = join(releaseDirectory, configuration.checksumName);
  const conflicts = [];
  for (const target of [installerPath, checksumPath]) {
    const kind = await pathKind(target);
    if (kind === "directory" || kind === "other") throw new Error(`A non-file artifact blocks release output: ${target}`);
    if (kind === "file") conflicts.push(basename(target));
  }
  if (directoryKind || conflicts.length > 0) {
    write(`WARNING: Release destination already exists: ${configuration.releaseDirectory}\\`);
    if (conflicts.length > 0) write(`Existing target files: ${conflicts.join(", ")}`);
    write("Only the matching installer and checksum will be replaced; unrelated files will be preserved.");
    if (!await askYesNo(ask, write, "Overwrite existing release artifacts? (Y/N): ")) return null;
  }
  return { releaseDirectory, installerPath, checksumPath, overwriteConfirmed: directoryKind !== null || conflicts.length > 0 };
}

async function commitReleaseArtifacts({ stagedInstaller, stagedChecksum, destination, configuration, hashFile }) {
  const { releaseDirectory, installerPath, checksumPath, overwriteConfirmed } = destination;
  const createdDirectory = (await pathKind(releaseDirectory)) === null;
  await mkdir(releaseDirectory, { recursive: true });

  const targets = [
    { source: stagedInstaller, target: installerPath },
    { source: stagedChecksum, target: checksumPath },
  ];
  const backups = [];
  const installed = [];
  const backupSuffix = `.backup-${process.pid}-${randomUUID()}`;
  try {
    for (const item of targets) {
      const kind = await pathKind(item.target);
      if (kind && !overwriteConfirmed) throw new Error(`Refusing to overwrite an unconfirmed artifact: ${item.target}`);
      if (kind) {
        const backup = `${item.target}${backupSuffix}`;
        await rename(item.target, backup);
        backups.push({ backup, target: item.target });
      }
    }
    for (const item of targets) {
      await rename(item.source, item.target);
      installed.push(item.target);
    }

    const actualHash = await hashFile(installerPath);
    const expectedHash = parseChecksumFile(await readFile(checksumPath, "utf8"), configuration.installerName);
    if (actualHash !== expectedHash) throw new Error("Final installer SHA-256 does not match its checksum file.");
    for (const backup of backups) await rm(backup.backup, { force: true }).catch(() => {});
    return actualHash;
  } catch (error) {
    for (const target of installed.reverse()) await rm(target, { force: true }).catch(() => {});
    for (const backup of backups.reverse()) await rename(backup.backup, backup.target).catch(() => {});
    if (createdDirectory) await rmdir(releaseDirectory).catch(() => {});
    throw error;
  }
}

export async function runInteractiveReleaseBuilder({
  root = projectRoot,
  ask,
  write = console.log,
  preflight = ensureBuildTools,
  syncVersions = syncVersionMetadata,
  buildInno = runManualInnoBuilder,
  hashFile = hashFileWithPowerShell,
}) {
  if (typeof ask !== "function") throw new Error("An interactive prompt handler is required.");

  const configuration = await askForConfiguration(ask, write);
  const destinationPath = `${configuration.releaseDirectory.split(sep).join("\\")}\\`;
  write("========================================");
  write("Release Configuration");
  write("");
  write(`Version: ${configuration.version}`);
  write(`Type: ${configuration.releaseType}`);
  write("");
  write("Output:");
  write(destinationPath);
  write("");
  write("Installer:");
  write(configuration.installerName);
  write("========================================");
  if (!await askYesNo(ask, write, "Continue? (Y/N): ")) {
    write("Release cancelled. No project configuration was changed.");
    return { status: "cancelled" };
  }

  const destination = await ensureReleaseDestination(root, configuration, ask, write);
  if (!destination) {
    write("Release cancelled. No project configuration was changed.");
    return { status: "cancelled" };
  }

  const isccPath = preflight();
  const configPath = join(root, versionConfigPath);
  const originalConfig = await readFile(configPath, "utf8");
  const updatedConfig = updateAppVersionSource(originalConfig, configuration.version, configuration.beta);
  if (updatedConfig !== originalConfig) await writeFile(configPath, updatedConfig, "utf8");
  await syncVersions(root);

  const stageDirectory = join(
    root,
    "release",
    `.interactive-build-${configuration.version}-${configuration.releaseType}-${process.pid}-${randomUUID()}`,
  );
  const stageInstaller = join(stageDirectory, configuration.installerName);
  const stageChecksum = `${stageInstaller}.sha256`;
  let verifiedHash;
  try {
    await buildInno(root, stageDirectory, configuration, { isccPath, hashFile });

    if (await pathKind(stageInstaller) !== "file") throw new Error("The Inno build did not produce the expected installer.");
    if (await pathKind(stageChecksum) !== "file") throw new Error("The Inno build did not produce the expected checksum file.");
    if ((await lstat(stageInstaller)).size === 0) throw new Error("The generated Inno installer is empty.");

    verifiedHash = await commitReleaseArtifacts({
      stagedInstaller: stageInstaller,
      stagedChecksum: stageChecksum,
      destination,
      configuration,
      hashFile,
    });
  } finally {
    await rm(stageDirectory, { recursive: true, force: true }).catch(() => {});
  }

  const installerRelative = relativeWindowsPath(root, destination.installerPath);
  const checksumRelative = relativeWindowsPath(root, destination.checksumPath);
  write("========================================");
  write("       RELEASE BUILD SUCCESSFUL");
  write("========================================");
  write("");
  write(`Version: ${configuration.version}`);
  write(`Type: ${configuration.releaseType}`);
  write("");
  write("Installer:");
  write(installerRelative);
  write("");
  write("SHA-256:");
  write(checksumRelative);
  write("");
  write(`Full SHA-256: ${verifiedHash}`);
  write("Checksum verification: PASSED");
  write("========================================");
  return { status: "success", configuration, installerPath: destination.installerPath, checksumPath: destination.checksumPath, sha256: verifiedHash };
}

async function main() {
  console.log("========================================");
  console.log("       FABLE LAUNCHER RELEASE BUILDER");
  console.log("========================================");
  console.log("");

  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const result = await runInteractiveReleaseBuilder({
      ask: (message) => prompt.question(message),
      root: projectRoot,
    });
    if (result.status === "cancelled") return;
  } finally {
    prompt.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = error.exitCode ?? 1;
  });
}
