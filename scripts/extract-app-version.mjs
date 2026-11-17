// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { isValidAppVersion, readAppVersion } from "./sync-app-version.mjs";

async function main() {
  const [field, candidate] = process.argv.slice(2);
  if (field === "validate-version") {
    if (!isValidAppVersion(candidate ?? "")) throw new Error("Application version is not valid SemVer.");
    process.stdout.write(candidate);
    return;
  }

  const config = await readAppVersion(process.cwd());
  if (field === "version") process.stdout.write(config.version);
  else if (field === "beta") process.stdout.write(String(config.beta));
  else if (field === "channel") process.stdout.write(config.beta ? "beta" : "stable");
  else throw new Error(`Unsupported field requested: ${field}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
