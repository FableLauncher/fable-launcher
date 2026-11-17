// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { formatStorageBytes, sortStorageInstances } from "../src/features/settings/storage.ts";

const storageInstance = (id, name, sizeBytes) => ({
  id,
  name,
  minecraftVersion: "1.21.1",
  loader: "Fabric",
  gameDirectory: `C:/Games/${id}`,
  icon: null,
  sizeBytes,
  sizeError: null,
  volumeId: "C:\\",
});

test("formats byte counts with readable units and limited precision", () => {
  assert.equal(formatStorageBytes(0), "0 B");
  assert.equal(formatStorageBytes(1024), "1 KB");
  assert.equal(formatStorageBytes(1.5 * 1024 ** 3), "1.5 GB");
  assert.equal(formatStorageBytes(-1), "Unable to calculate");
});

test("sorts largest first by default while keeping unknown sizes last", () => {
  const values = [
    storageInstance("small", "Small", 100),
    storageInstance("unknown", "Unknown", null),
    storageInstance("large", "Large", 200),
  ];
  assert.deepEqual(sortStorageInstances(values, "size", "desc").map(({ id }) => id), [
    "large",
    "small",
    "unknown",
  ]);
});

test("supports sorting by name and ascending size", () => {
  const values = [storageInstance("z", "Zulu", 200), storageInstance("a", "Alpha", 100)];
  assert.deepEqual(sortStorageInstances(values, "name", "asc").map(({ name }) => name), [
    "Alpha",
    "Zulu",
  ]);
  assert.deepEqual(sortStorageInstances(values, "size", "asc").map(({ sizeBytes }) => sizeBytes), [
    100,
    200,
  ]);
});
