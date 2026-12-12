// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export function formatCompactCount(value: number, locale = "en-US") {
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    compactDisplay: "short",
    maximumFractionDigits: 1,
  }).format(value);
}
