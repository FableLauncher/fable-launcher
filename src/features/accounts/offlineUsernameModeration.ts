// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import blockedTerms from "./offline-username-blocklist.json" with { type: "json" };

// Keep the blocked terms in the shared JSON file; the Rust validator reads the same source.
const minecraftUsernamePattern = /^[A-Za-z0-9_]{3,16}$/;
const offensiveSuffixes = ["ed", "er", "ers", "face", "head", "hole", "ing", "s", "wipe"];
const substitutions: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
};

export const OFFLINE_USERNAME_FORMAT_ERROR =
  "Username must be 3–16 characters and contain only letters, numbers, and underscores.";
export const OFFLINE_USERNAME_MODERATION_ERROR =
  "This username is not allowed. Please choose another one.";

function normalizeForModeration(username: string) {
  return Array.from(username.toLowerCase(), (character) => substitutions[character] ?? character).join("");
}

function containsBlockedTerm(normalized: string, term: string) {
  for (let start = 0; start < normalized.length; start += 1) {
    if (start > 0 && normalized[start - 1] !== "_") continue;
    let cursor = start;
    let matched = true;
    for (const character of term) {
      while (normalized[cursor] === "_") cursor += 1;
      if (normalized[cursor] !== character) {
        matched = false;
        break;
      }
      cursor += 1;
    }
    if (!matched) continue;
    if (cursor === normalized.length || normalized[cursor] === "_") return true;
    const remaining = normalized.slice(cursor).split("_", 1)[0];
    if (offensiveSuffixes.includes(remaining)) return true;
  }
  return false;
}

export function isBlockedOfflineUsername(username: string) {
  const normalized = normalizeForModeration(username);
  return (blockedTerms as string[]).some((term) => containsBlockedTerm(normalized, term));
}

export function validateOfflineUsername(username: string): string | null {
  if (!minecraftUsernamePattern.test(username)) return OFFLINE_USERNAME_FORMAT_ERROR;
  if (isBlockedOfflineUsername(username)) return OFFLINE_USERNAME_MODERATION_ERROR;
  return null;
}

export const OFFLINE_USERNAME_BLOCKED_TERMS = blockedTerms as string[];
