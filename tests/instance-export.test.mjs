// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExportTree,
  estimateExportSize,
  formatExportSize,
  getExportSelectionStats,
  isValidPackVersion,
  safePackFileName,
  setExportNodeSelection,
  validateExportPackName,
} from "../src/features/instanceExport.ts";

const entries = [
  { name: "config", path: "config", isDirectory: true, sizeBytes: 13, fileCount: 2 },
  { name: "nested", path: "config/nested", isDirectory: true, sizeBytes: 8, fileCount: 1 },
  { name: "a.json", path: "config/a.json", isDirectory: false, sizeBytes: 5, fileCount: 1 },
  { name: "b.json", path: "config/nested/b.json", isDirectory: false, sizeBytes: 8, fileCount: 1 },
  { name: "options.txt", path: "options.txt", isDirectory: false, sizeBytes: 3, fileCount: 1 },
  { name: "empty", path: "empty", isDirectory: true, sizeBytes: 0, fileCount: 0 },
];

test("builds a hierarchical tree and recursively selects and deselects directories", () => {
  const tree = buildExportTree(entries);
  const config = tree.find((entry) => entry.path === "config");
  assert.ok(config);
  assert.equal(config.children.length, 2);
  const selected = new Set(entries.filter((entry) => !entry.isDirectory || entry.fileCount === 0).map((entry) => entry.path));
  assert.equal(estimateExportSize(entries, selected), 16);
  assert.equal(estimateExportSize(entries, new Set(["config/a.json"]), 1024), 1029);
  let stats = getExportSelectionStats(tree, selected);
  assert.equal(stats.get("config").selectedFileCount, 2);
  assert.equal(stats.get("config").selectedBytes, 13);
  assert.equal(stats.get("empty").checked, true);
  assert.equal(stats.get("empty").selectedItemCount, 1);
  const deselected = setExportNodeSelection(config, selected, false);
  stats = getExportSelectionStats(tree, deselected);
  assert.equal(stats.get("config").checked, false);
  assert.equal(stats.get("config").selectedFileCount, 0);
  assert.equal(stats.get("options.txt").checked, true);
  const reselected = setExportNodeSelection(config, deselected, true);
  assert.equal(getExportSelectionStats(tree, reselected).get("config").checked, true);
});

test("validates pack names and semantic versions and produces safe filenames", () => {
  assert.equal(validateExportPackName(" Survival Pack "), null);
  assert.ok(validateExportPackName("bad/name"));
  assert.ok(validateExportPackName("CON"));
  assert.equal(isValidPackVersion("1.0.0"), true);
  assert.equal(isValidPackVersion("1.2.3-beta.1+build"), true);
  assert.equal(isValidPackVersion("1.2.3-01"), false);
  assert.equal(isValidPackVersion("v1.0"), false);
  assert.equal(safePackFileName('World: "A"', "1.0.0"), "World_ _A_ v1.0.0.fablepack");
});

test("formats selected export size values", () => {
  assert.equal(formatExportSize(0), "0 B");
  assert.equal(formatExportSize(1024), "1 KB");
  assert.equal(formatExportSize(1.5 * 1024 ** 2), "1.5 MB");
});
