// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  consoleLineSeverity,
  linesForConsoleSession,
  mergeConsoleLines,
  MAX_VISIBLE_CONSOLE_LINES,
} from "../src/features/console/model.ts";

function line(sessionId, sequence, text = `line ${sequence}`, stream = "stdout") {
  return { instanceId: `instance-${sessionId}`, sessionId, sequence, stream, line: text, timestamp: sequence };
}

test("console history and live output deduplicate by sequence and stay session-scoped", () => {
  const snapshot = [line("session-a", 1), line("session-a", 2)];
  const eventsBetweenSubscribeAndSnapshot = [line("session-a", 2), line("session-a", 3), line("session-b", 1)];
  const merged = mergeConsoleLines(snapshot, linesForConsoleSession(eventsBetweenSubscribeAndSnapshot, "session-a"));

  assert.deepEqual(merged.map((entry) => entry.sequence), [1, 2, 3]);
  assert.deepEqual(linesForConsoleSession([...merged, line("session-b", 1)], "session-a").map((entry) => entry.sessionId), [
    "session-a", "session-a", "session-a",
  ]);
});

test("history/live reconciliation retains stdout and stderr lines in sequence order", () => {
  const snapshot = [line("session-a", 1, "startup from snapshot", "stdout")];
  const live = [
    line("session-a", 2, "warning on stdout", "stdout"),
    line("session-a", 3, "native library failure", "stderr"),
    line("session-b", 1, "other instance output", "stderr"),
  ];
  const reconciled = mergeConsoleLines(snapshot, linesForConsoleSession(live, "session-a"));

  assert.deepEqual(reconciled.map(({ sequence, stream, line: text }) => [sequence, stream, text]), [
    [1, "stdout", "startup from snapshot"],
    [2, "stdout", "warning on stdout"],
    [3, "stderr", "native library failure"],
  ]);
});

test("console output remains bounded and preserves the newest captured lines", () => {
  const retained = mergeConsoleLines([], Array.from(
    { length: MAX_VISIBLE_CONSOLE_LINES + 20 },
    (_, index) => line("session-a", index + 1),
  ));

  assert.equal(retained.length, MAX_VISIBLE_CONSOLE_LINES);
  assert.equal(retained[0].sequence, 21);
  assert.equal(retained.at(-1).sequence, MAX_VISIBLE_CONSOLE_LINES + 20);
});

test("console severity counters classify errors and warnings conservatively", () => {
  assert.equal(consoleLineSeverity(line("session-a", 1, "[main/ERROR]: Failed")), "error");
  assert.equal(consoleLineSeverity(line("session-a", 2, "java.lang.Exception: failure")), "error");
  assert.equal(consoleLineSeverity(line("session-a", 3, "[main/WARN]: Deprecated")), "warning");
  assert.equal(consoleLineSeverity(line("session-a", 4, "Realm warning: error rate limited")), "error");
  assert.equal(consoleLineSeverity(line("session-a", 5, "Connected to server")), "normal");
});

test("console clipboard failures report the caught failure reason", () => {
  const source = readFileSync(new URL("../src/pages/MinecraftConsole.tsx", import.meta.url), "utf8");
  const copyHandler = source.slice(source.indexOf("const copyConsole"), source.indexOf("const stopSession"));

  assert.match(copyHandler, /catch\s*\(reason: unknown\)\s*\{\s*reportError\("console\.errors\.clipboard", "Unable to copy Minecraft console output\.", reason\);/);
});

test("console errors are announced once while initialization remains a status", () => {
  const source = readFileSync(new URL("../src/pages/MinecraftConsole.tsx", import.meta.url), "utf8");

  assert.match(source, /className=\{`minecraft-console-initialization\$\{error \? " is-error" : ""\}`\} role="status"/);
  assert.doesNotMatch(source, /role=\{error \? "alert" : "status"\}/);
  assert.match(source, /\{error \? <p className="minecraft-console-error" role="alert">\{t\(error\)\}<\/p> : null\}/);
});

test("console copy action is disabled when no output is available", () => {
  const source = readFileSync(new URL("../src/pages/MinecraftConsole.tsx", import.meta.url), "utf8");
  const copyAction = source.split(/\r?\n/).find((line) => line.includes("void copyConsole()")) ?? "";

  assert.match(copyAction, /disabled=\{lines\.length === 0\}/);
});
