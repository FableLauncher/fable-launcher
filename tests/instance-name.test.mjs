// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { generateInstanceName, validateInstanceName } from "../src/features/instanceName.ts";

test("instance name defaults to the Minecraft version", () => {
  assert.equal(generateInstanceName("1.20.4", []), "1.20.4");
});

test("duplicate version names receive the next available suffix", () => {
  assert.equal(generateInstanceName("1.20.4", ["1.20.4"]), "1.20.4(1)");
  assert.equal(generateInstanceName("1.20.4", ["1.20.4", "1.20.4(1)"]), "1.20.4(2)");
  assert.equal(generateInstanceName("1.20.4", ["1.20.4", "1.20.4(2)"]), "1.20.4(1)");
});

test("instance name validation rejects empty and invalid filesystem names", () => {
  assert.match(validateInstanceName("  "), /valid instance name/i);
  assert.match(validateInstanceName("bad/name"), /valid instance name/i);
  assert.match(validateInstanceName("CON.txt"), /valid instance name/i);
  assert.match(validateInstanceName("x".repeat(65)), /valid instance name/i);
  assert.equal(validateInstanceName("  My Custom Pack  "), null);
});

test("New Instance name input is editable and submits the controlled value", async () => {
  const source = await readFile(new URL("../src/components/instances/InstanceDialogs.tsx", import.meta.url), "utf8");
  const input = source.match(/<input\s+type="text"\s+value=\{name\}[\s\S]*?\/>/)?.[0];
  assert.ok(input);

  assert.match(input, /value=\{name\}/);
  assert.match(input, /onChange=\{\(event\) => \{[\s\S]*?setName\(event\.target\.value\)/);
  assert.doesNotMatch(input, /\breadOnly\b|\bdisabled\b/);
  assert.match(source, /await onCreate\(name,\s*version,/);
  assert.match(source, /nameEditedRef\.current = true/);
  assert.match(source, /!nameEditedRef\.current/);
});
