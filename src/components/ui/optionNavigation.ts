// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export interface NavigableOption {
  disabled?: boolean;
}

export function getNextEnabledOptionIndex<T extends object>(
  options: readonly T[],
  currentIndex: number,
  direction: -1 | 1,
): number {
  if (options.length === 0) return -1;

  for (let step = 1; step <= options.length; step += 1) {
    const index = ((currentIndex + direction * step) % options.length + options.length) % options.length;
    const option = options[index];
    if (!("disabled" in option) || !option.disabled) return index;
  }
  return -1;
}