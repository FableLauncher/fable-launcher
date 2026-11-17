// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { MinecraftOutput } from "../../types/instance";

export const MAX_VISIBLE_CONSOLE_LINES = 500;

export function mergeConsoleLines(current: MinecraftOutput[], incoming: MinecraftOutput[]) {
  const lines = new Map(current.map((line) => [line.sequence, line]));
  for (const line of incoming) lines.set(line.sequence, line);
  return [...lines.values()]
    .sort((left, right) => left.sequence - right.sequence)
    .slice(-MAX_VISIBLE_CONSOLE_LINES);
}

export function consoleLineSeverity(line: MinecraftOutput): "error" | "warning" | "normal" {
  if (/\b(error|fatal|exception)\b/i.test(line.line)) return "error";
  if (/\b(warn|warning)\b/i.test(line.line)) return "warning";
  return "normal";
}

export function linesForConsoleSession(lines: MinecraftOutput[], sessionId: string) {
  return lines.filter((line) => line.sessionId === sessionId);
}

