// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export const MAX_SAVED_PROFILES = 5;

export function canAddProfile(profileCount: number): boolean {
  return profileCount < MAX_SAVED_PROFILES;
}

export function hasReachedProfileLimit(profileCount: number): boolean {
  return profileCount >= MAX_SAVED_PROFILES;
}

