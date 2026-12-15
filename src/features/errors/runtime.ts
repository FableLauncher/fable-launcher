// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

const sensitiveValuePattern = /(["']?)(access[_ -]?token|refresh[_ -]?token|api[_ -]?key|client[_ -]?secret|token|secret|password)\1\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi;
const bearerCredentialPattern = /\bBearer\s+\S+/gi;
const windowsPathPattern = /[A-Z]:\\[^\s]+/gi;

export function isRuntimeJavaScriptError(error: unknown): error is Error {
  return error instanceof Error;
}

export function normalizeThrownValue(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === "string") return new Error(error);
  return new Error(`A non-Error value was thrown (${error === null ? "null" : typeof error}).`);
}

export function sanitizeSensitiveText(value: string): string {
  return value
    .replace(sensitiveValuePattern, "$1$2=<redacted>$1")
    .replace(bearerCredentialPattern, "Bearer <redacted>")
    .replace(windowsPathPattern, "<path>");
}
