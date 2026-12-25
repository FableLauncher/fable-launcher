// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export interface MinecraftLogEntry {
  instanceId: string;
  stream: "stdout" | "stderr";
  line: string;
  timestamp: number;
}

export interface SequencedMinecraftLogEntry extends MinecraftLogEntry {
  sequence: number;
}

export interface LogTail {
  entries: SequencedMinecraftLogEntry[];
  availableFrom: number | null;
  gap: boolean;
}

export interface LogProjection {
  push(entry: MinecraftLogEntry): SequencedMinecraftLogEntry;
  tail(instanceId: string, afterSequence: number): LogTail;
  instances(): string[];
  clear(instanceId: string): void;
}

export function createLogProjection(limit = 500): LogProjection {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const sequences = new Map<string, SequencedMinecraftLogEntry[]>();
  let nextSequence = 0;

  return {
    push(entry) {
      const sequenced = { sequence: ++nextSequence, ...entry };
      const entries = sequences.get(entry.instanceId) ?? [];
      entries.push(sequenced);
      if (entries.length > boundedLimit) entries.splice(0, entries.length - boundedLimit);
      sequences.set(entry.instanceId, entries);
      return sequenced;
    },
    tail(instanceId, afterSequence) {
      const entries = sequences.get(instanceId) ?? [];
      if (entries.length === 0) {
        return { entries: [], availableFrom: null, gap: false };
      }
      const availableFrom = entries[0].sequence;
      const gap = afterSequence === 0
        ? availableFrom > 1
        : afterSequence + 1 < availableFrom;
      return {
        entries: entries.filter((entry) => entry.sequence > afterSequence),
        availableFrom,
        gap,
      };
    },
    instances() {
      return [...sequences.keys()];
    },
    clear(instanceId) {
      sequences.delete(instanceId);
    },
  };
}
