// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type VisualMode = "visible" | "minimized" | "quiet";
export type TeardownMode = "off" | "retained" | "shadow" | "qualified";

export interface MainVisibilityState {
  generation: number;
  revision: number;
  shown: boolean;
  minimized: boolean;
  teardownMode: TeardownMode;
}

export function deriveVisualMode(state: Pick<MainVisibilityState, "shown" | "minimized" | "teardownMode">): VisualMode {
  if (!state.shown) return "quiet";
  return state.minimized ? "minimized" : "visible";
}

export interface VisualPolicy {
  apply(state: MainVisibilityState): void;
  subscribe(listener: (mode: VisualMode) => void): () => void;
  addPause(id: string, callback: () => void): () => void;
  addResume(id: string, callback: () => void): () => void;
  getMode(): VisualMode;
  dispose(): void;
}

export function createVisualPolicy(initial: MainVisibilityState = {
  generation: 0,
  revision: 0,
  shown: true,
  minimized: false,
  teardownMode: "off",
}): VisualPolicy {
  let state = initial;
  let mode = deriveVisualMode(state);
  let latestGeneration = state.generation;
  let latestRevision = state.revision;
  let disposed = false;
  const listeners = new Set<(mode: VisualMode) => void>();
  const pauses = new Map<string, () => void>();
  const resumes = new Map<string, () => void>();

  const applyMode = (next: VisualMode) => {
    if (disposed || next === mode) return;
    mode = next;
    if (next === "visible") {
      for (const resume of resumes.values()) resume();
    } else {
      for (const pause of pauses.values()) pause();
    }
    for (const listener of listeners) listener(next);
  };

  return {
    apply(next) {
      if (disposed) return;
      if (next.generation < latestGeneration) return;
      if (next.generation === latestGeneration && next.revision <= latestRevision) return;
      latestGeneration = next.generation;
      latestRevision = next.revision;
      state = next;
      applyMode(deriveVisualMode(next));
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(mode);
      return () => listeners.delete(listener);
    },
    addPause(id, callback) {
      pauses.set(id, callback);
      if (mode !== "visible") callback();
      return () => pauses.delete(id);
    },
    addResume(id, callback) {
      resumes.set(id, callback);
      return () => resumes.delete(id);
    },
    getMode() {
      return mode;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (mode !== "visible") {
        for (const resume of resumes.values()) resume();
      }
      pauses.clear();
      resumes.clear();
      listeners.clear();
    },
  };
}
