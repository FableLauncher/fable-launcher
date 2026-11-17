// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";

const RELEASE_POINTERS = Object.freeze({
  beta: "Beta",
  stable: "Release",
});

export function validateTauriPublicKey(publicKey) {
  if (typeof publicKey !== "string") {
    throw new Error("The Tauri updater public key is not a valid minisign public key.");
  }

  const normalized = publicKey.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw new Error("The Tauri updater public key is not a valid minisign public key.");
  }

  const decoded = Buffer.from(normalized, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== normalized) {
    throw new Error("The Tauri updater public key is not a valid minisign public key.");
  }

  const decodedText = decoded.toString("utf8");
  if (!Buffer.from(decodedText, "utf8").equals(decoded)) {
    throw new Error("The Tauri updater public key is not a valid minisign public key.");
  }

  const [comment, encodedKey, ...extraLines] = decodedText.split(/\r?\n/);
  if (
    extraLines.length > 1
    || (extraLines.length === 1 && extraLines[0] !== "")
    || !/^untrusted comment: minisign public key: [0-9A-Fa-f]{16}$/.test(comment ?? "")
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedKey ?? "")
  ) {
    throw new Error("The Tauri updater public key is not a valid minisign public key.");
  }

  const keyBytes = Buffer.from(encodedKey, "base64");
  if (
    keyBytes.length !== 42
    || keyBytes.toString("base64") !== encodedKey
    || !(
      (keyBytes[0] === 0x45 && keyBytes[1] === 0x64)
      || (keyBytes[0] === 0x45 && keyBytes[1] === 0x44)
    )
  ) {
    throw new Error("The Tauri updater public key is not a valid minisign public key.");
  }

  return normalized;
}

export async function readTauriPublicKey(publicKeyPath) {
  let publicKey;
  try {
    publicKey = await readFile(publicKeyPath, "utf8");
  } catch {
    throw new Error("The Tauri updater public key file could not be read.");
  }
  return validateTauriPublicKey(publicKey);
}

export function createTauriUpdaterConfig(channel, publicKey) {
  const endpoint = getTauriUpdaterEndpoint(channel);
  const validatedPublicKey = validateTauriPublicKey(publicKey);

  return {
    bundle: {
      createUpdaterArtifacts: true,
      targets: ["nsis"],
    },
    plugins: {
      updater: {
        requireSignedVersion: true,
        pubkey: validatedPublicKey,
        endpoints: [endpoint],
      },
    },
  };
}

export function getTauriUpdaterEndpoint(channel) {
  const tag = RELEASE_POINTERS[channel];
  if (!tag) throw new Error("Updater channel must be exactly beta or stable.");
  return `https://github.com/FableLauncher/Installer/releases/download/${tag}/latest.json`;
}

export function getTauriUpdaterChannel(betaValue) {
  if (betaValue === true) return "beta";
  if (betaValue === false) return "stable";
  throw new Error("APP_VERSION.beta must explicitly select the beta or stable channel.");
}
