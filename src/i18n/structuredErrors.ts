// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { i18n } from "./configuration.ts";
import type { StructuredError } from "./types.ts";

export const STRUCTURED_ERROR_FALLBACK = "An unexpected error occurred.";

export function translateStructuredError(
  { code, params }: StructuredError,
  fallback = STRUCTURED_ERROR_FALLBACK,
): string {
  if (!/^[A-Z][A-Z0-9_]*$/.test(code)) return fallback;
  if (!i18n.isInitialized || !i18n.exists(code, { ns: "errors" })) {
    return fallback;
  }

  const reserved = new Set([
    "ns", "lng", "defaultValue", "returnObjects", "count", "context",
    "ordinal", "replace", "fallbackLng",
  ]);
  const safeParams = Object.fromEntries(
    Object.entries(params ?? {}).filter(([key]) => !reserved.has(key)),
  );

  return i18n.t(code, {
    ns: "errors",
    ...safeParams,
    defaultValue: fallback,
  });
}
