// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type {
  MinecraftGameStateChange,
  MinecraftGameStateSnapshot,
  MinecraftLaunchState,
} from "../../types/instance";

export interface MinecraftGameStateProjection {
  launchStates: Record<string, MinecraftLaunchState>;
  activeSessionIds: Record<string, string>;
  terminalFailures: Record<string, MinecraftGameStateChange>;
}

export interface GameStateReconciler {
  accept(change: MinecraftGameStateChange): void;
  hydrate(snapshot: MinecraftGameStateSnapshot): void;
}

function launchStateForNativeState(state: string): MinecraftLaunchState {
  switch (state) {
    case "running":
      return "running";
    case "stopping":
      return "stopping";
    case "exited":
    case "stopped":
      return "exited";
    case "failed":
    case "crashed":
      return "error";
    default:
      return "launching";
  }
}

export function createGameStateReconciler(
  onChange: (projection: MinecraftGameStateProjection) => void,
): GameStateReconciler {
  let initialized = false;
  let snapshotRevision = 0;
  let launchStates: Record<string, MinecraftLaunchState> = {};
  let activeSessionIds: Record<string, string> = {};
  let terminalFailures: Record<string, MinecraftGameStateChange> = {};
  const latestRevisionByInstance = new Map<string, number>();
  const pendingChanges: MinecraftGameStateChange[] = [];

  const publish = () => onChange({
    launchStates: { ...launchStates },
    activeSessionIds: { ...activeSessionIds },
    terminalFailures: { ...terminalFailures },
  });

  const apply = (change: MinecraftGameStateChange) => {
    if (change.revision <= snapshotRevision
      || change.revision <= (latestRevisionByInstance.get(change.instanceId) ?? 0)) {
      return;
    }
    latestRevisionByInstance.set(change.instanceId, change.revision);
    const launchState = launchStateForNativeState(change.state);
    launchStates = { ...launchStates, [change.instanceId]: launchState };
    if (launchState === "running" || launchState === "stopping" || launchState === "launching") {
      activeSessionIds = { ...activeSessionIds, [change.instanceId]: change.sessionId };
    } else {
      const { [change.instanceId]: _finishedSession, ...remainingSessions } = activeSessionIds;
      activeSessionIds = remainingSessions;
    }
    if (launchState === "error"
      && change.success === false
      && change.processStarted === true
      && !change.stoppedByLauncher) {
      terminalFailures = { ...terminalFailures, [change.instanceId]: change };
    } else {
      const { [change.instanceId]: _previousFailure, ...remainingFailures } = terminalFailures;
      terminalFailures = remainingFailures;
    }
    publish();
  };

  return {
    accept(change) {
      if (!initialized) {
        pendingChanges.push(change);
        return;
      }
      apply(change);
    },
    hydrate(snapshot) {
      launchStates = {};
      activeSessionIds = {};
      terminalFailures = {};
      latestRevisionByInstance.clear();
      snapshotRevision = snapshot.revision;
      for (const instance of snapshot.instances) {
        latestRevisionByInstance.set(instance.instanceId, instance.revision);
        const launchState = launchStateForNativeState(instance.state);
        launchStates[instance.instanceId] = launchState;
        if (launchState === "running" || launchState === "stopping" || launchState === "launching") {
          activeSessionIds[instance.instanceId] = instance.sessionId;
        }
        if (launchState === "error"
          && instance.success === false
          && instance.processStarted === true
          && !instance.stoppedByLauncher) {
          terminalFailures[instance.instanceId] = instance;
        }
      }
      initialized = true;
      pendingChanges
        .splice(0)
        .sort((first, second) => first.revision - second.revision)
        .forEach(apply);
      publish();
    },
  };
}
