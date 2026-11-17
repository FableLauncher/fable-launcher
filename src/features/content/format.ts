// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

const compactCountFormatter = new Intl.NumberFormat("en-US", {
  notation: "compact",
  compactDisplay: "short",
  maximumFractionDigits: 1,
});

export function formatCompactCount(value: number) {
  return compactCountFormatter.format(value);
}
