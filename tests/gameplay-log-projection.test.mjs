// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import { createLogProjection } from "../src/features/gameplay/logProjection.ts";
import { createGameStateReconciler } from "../src/features/gameplay/gameState.ts";
import { launchFailedNotification } from "../src/features/notifications/model.ts";

test("bounded log tail preserves sequence and reports overflow", () => {
  const projection = createLogProjection(3);
  projection.push({ instanceId: "game", stream: "stdout", line: "one", timestamp: 1 });
  projection.push({ instanceId: "game", stream: "stdout", line: "two", timestamp: 2 });
  projection.push({ instanceId: "game", stream: "stderr", line: "three", timestamp: 3 });
  projection.push({ instanceId: "game", stream: "stdout", line: "four", timestamp: 4 });

  assert.deepEqual(projection.tail("game", 1), {
    entries: [
      { sequence: 2, instanceId: "game", stream: "stdout", line: "two", timestamp: 2 },
      { sequence: 3, instanceId: "game", stream: "stderr", line: "three", timestamp: 3 },
      { sequence: 4, instanceId: "game", stream: "stdout", line: "four", timestamp: 4 },
    ],
    availableFrom: 2,
    gap: false,
  });
});

test("rejoin after an unbounded gap reports the oldest available sequence", () => {
  const projection = createLogProjection(2);
  projection.push({ instanceId: "game", stream: "stdout", line: "one", timestamp: 1 });
  projection.push({ instanceId: "game", stream: "stdout", line: "two", timestamp: 2 });
  projection.push({ instanceId: "game", stream: "stderr", line: "three", timestamp: 3 });

  assert.deepEqual(projection.tail("game", 0), {
    entries: [
      { sequence: 2, instanceId: "game", stream: "stdout", line: "two", timestamp: 2 },
      { sequence: 3, instanceId: "game", stream: "stderr", line: "three", timestamp: 3 },
    ],
    availableFrom: 2,
    gap: true,
  });
});

test("visible resume can rehydrate all bounded known game tails", () => {
  const projection = createLogProjection(2);
  projection.push({ instanceId: "game-a", stream: "stdout", line: "a", timestamp: 1 });
  projection.push({ instanceId: "game-b", stream: "stderr", line: "b", timestamp: 2 });
  assert.deepEqual(projection.instances().sort(), ["game-a", "game-b"]);
});

test("bootstrap reconciles events received after subscription against the native snapshot", () => {
  const updates = [];
  const reconciler = createGameStateReconciler((state) => updates.push(state));
  reconciler.accept({
    revision: 8,
    instanceId: "instance-a",
    sessionId: "session-a",
    state: "running",
  });

  reconciler.hydrate({ revision: 7, instances: [] });

  assert.deepEqual(updates.at(-1), {
    launchStates: { "instance-a": "running" },
    activeSessionIds: { "instance-a": "session-a" },
    terminalFailures: {},
  });
});

test("the current native snapshot wins over an older buffered terminal event", () => {
  const updates = [];
  const reconciler = createGameStateReconciler((state) => updates.push(state));
  reconciler.accept({
    revision: 10,
    instanceId: "instance-a",
    sessionId: "session-a",
    state: "exited",
  });

  reconciler.hydrate({
    revision: 11,
    instances: [{
      revision: 11,
      instanceId: "instance-a",
      sessionId: "session-a",
      state: "running",
    }],
  });

  assert.deepEqual(updates.at(-1), {
    launchStates: { "instance-a": "running" },
    activeSessionIds: { "instance-a": "session-a" },
    terminalFailures: {},
  });
});

test("live revisions are reconciled per instance and stale sessions cannot replace newer ones", () => {
  const updates = [];
  const reconciler = createGameStateReconciler((state) => updates.push(state));
  reconciler.hydrate({ revision: 4, instances: [] });

  reconciler.accept({
    revision: 7,
    instanceId: "instance-a",
    sessionId: "new-session",
    state: "running",
  });
  reconciler.accept({
    revision: 5,
    instanceId: "instance-a",
    sessionId: "old-session",
    state: "exited",
  });
  reconciler.accept({
    revision: 5,
    instanceId: "instance-b",
    sessionId: "session-b",
    state: "stopping",
  });

  assert.deepEqual(updates.at(-1), {
    launchStates: { "instance-a": "running", "instance-b": "stopping" },
    activeSessionIds: { "instance-a": "new-session", "instance-b": "session-b" },
    terminalFailures: {},
  });
});

test("terminal events release the active session while preserving the final UI status", () => {
  const updates = [];
  const reconciler = createGameStateReconciler((state) => updates.push(state));
  reconciler.hydrate({
    revision: 1,
    instances: [{
      revision: 1,
      instanceId: "instance-a",
      sessionId: "session-a",
      state: "running",
    }],
  });

  reconciler.accept({
    revision: 2,
    instanceId: "instance-a",
    sessionId: "session-a",
    state: "exited",
  });

  assert.deepEqual(updates.at(-1), {
    launchStates: { "instance-a": "exited" },
    activeSessionIds: {},
    terminalFailures: {},
  });
});

test("restoration preserves an unexpected game exit for crash recovery notification", () => {
  const updates = [];
  const reconciler = createGameStateReconciler((state) => updates.push(state));
  const failedSession = {
    revision: 12,
    instanceId: "instance-a",
    sessionId: "session-a",
    state: "failed",
    exitCode: null,
    success: false,
    processStarted: true,
    stoppedByLauncher: false,
  };

  reconciler.hydrate({ revision: 12, instances: [failedSession] });

  assert.deepEqual(updates.at(-1), {
    launchStates: { "instance-a": "error" },
    activeSessionIds: {},
    terminalFailures: { "instance-a": failedSession },
  });
});

test("restoration does not treat failed launch preparation as a crashed process", () => {
  const updates = [];
  const reconciler = createGameStateReconciler((state) => updates.push(state));

  reconciler.hydrate({
    revision: 13,
    instances: [{
      revision: 13,
      instanceId: "instance-a",
      sessionId: "session-a",
      state: "failed",
      exitCode: null,
      success: false,
      processStarted: false,
      stoppedByLauncher: false,
    }],
  });

  assert.deepEqual(updates.at(-1), {
    launchStates: { "instance-a": "error" },
    activeSessionIds: {},
    terminalFailures: {},
  });
});

test("unexpected game exit notification dedupes by native session identity", () => {
  const instance = { id: "instance-a", name: "Survival" };

  const notification = launchFailedNotification(instance, "Minecraft exited unexpectedly.", "session-a");

  assert.equal(notification.dedupeKey, "minecraft-session-failed:session-a");
});
