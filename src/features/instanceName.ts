// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export function generateInstanceName(minecraftVersion: string, existingNames: Iterable<string>) {
  const names = new Set(existingNames);
  if (!names.has(minecraftVersion)) return minecraftVersion;

  let suffix = 1;
  while (names.has(`${minecraftVersion}(${suffix})`)) suffix += 1;
  return `${minecraftVersion}(${suffix})`;
}

export function validateInstanceName(name: string) {
  const normalized = name.trim();
  const isControlCharacter = (character: string) => /\p{Cc}/u.test(character);
  const invalidCharacters = /[<>:"/\\|?*]/;
  if (
    normalized.length === 0
    || new TextEncoder().encode(normalized).length > 64
    || normalized.endsWith(".")
    || invalidCharacters.test(normalized)
    || Array.from(normalized).some(isControlCharacter)
  ) {
    return "Choose a valid instance name.";
  }

  const stem = normalized.split(".")[0].toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
    return "Choose a valid instance name.";
  }
  return null;
}
