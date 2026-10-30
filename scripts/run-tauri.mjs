import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { syncAppVersion } from "./sync-app-version.mjs";
import {
  createTauriUpdaterConfig,
  getTauriUpdaterChannel,
  readTauriPublicKey,
} from "./tauri-updater-config.mjs";

await syncAppVersion();

const rootDirectory = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const enableUpdater = process.env.FABLE_TAURI_UPDATER_ENABLED === "1";
const environment = { ...process.env };
let temporaryDirectory;

try {
  if (enableUpdater) {
    if (args.some((argument) => argument === "--config" || argument.startsWith("--config="))) {
      throw new Error("Custom --config overlays are not allowed when configuring the fixed-channel updater.");
    }

    const publicKeyPath = process.env.FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH;
    if (!publicKeyPath) {
      throw new Error("Updater enablement requires FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH.");
    }
    if (!isAbsolute(publicKeyPath)) {
      throw new Error("FABLE_TAURI_UPDATER_PUBLIC_KEY_PATH must be an absolute path.");
    }
    if ((args[0] === "build" || args[0] === "bundle") && !process.env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
      throw new Error("Signed updater builds require TAURI_SIGNING_PRIVATE_KEY; no key contents were logged.");
    }

    const versionConfigPath = resolve(rootDirectory, "src/config/appVersion.ts");
    const source = await readFile(versionConfigPath, "utf8");
    const sourceFile = ts.createSourceFile(versionConfigPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const declaration = sourceFile.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => statement.declarationList.declarations)
      .find((item) => ts.isIdentifier(item.name) && item.name.text === "APP_VERSION");
    const initializer = declaration?.initializer;
    const config = initializer && ts.isAsExpression(initializer) ? initializer.expression : initializer;
    if (!config || !ts.isObjectLiteralExpression(config)) {
      throw new Error("APP_VERSION must be an object literal to select the updater channel.");
    }
    const betaProperty = config.properties.find((item) =>
      ts.isPropertyAssignment(item) && ts.isIdentifier(item.name) && item.name.text === "beta",
    );
    if (!betaProperty || !ts.isPropertyAssignment(betaProperty)) {
      throw new Error("APP_VERSION.beta must be an explicit boolean literal.");
    }
    const betaValue = betaProperty.initializer;
    const beta = ts.isBooleanLiteral(betaValue)
      ? betaValue.kind === ts.SyntaxKind.TrueKeyword
      : undefined;
    const channel = getTauriUpdaterChannel(beta);

    const publicKey = await readTauriPublicKey(resolve(publicKeyPath));
    temporaryDirectory = await mkdtemp(resolve(tmpdir(), "fable-tauri-updater-"));
    const configPath = resolve(temporaryDirectory, "updater.json");
    await writeFile(configPath, JSON.stringify(createTauriUpdaterConfig(channel, publicKey), null, 2), "utf8");
    args.push("--config", configPath);
    environment.FABLE_TAURI_UPDATER_ENABLED = "1";
  } else {
    environment.FABLE_TAURI_UPDATER_ENABLED = "0";
  }

  const tauriCliPath = fileURLToPath(new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url));
  const result = spawnSync(process.execPath, [tauriCliPath, ...args], {
    cwd: rootDirectory,
    env: environment,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
}
