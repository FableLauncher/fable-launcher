// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { formatCompactCount } from "../src/features/content/format.ts";

test("compact content counts use the selected locale conventions", () => {
  assert.equal(formatCompactCount(950, "en"), "950");
  assert.equal(formatCompactCount(1_250, "en"), "1.3K");
  assert.equal(formatCompactCount(18_000_000, "en"), "18M");
  assert.equal(formatCompactCount(6_900_000, "en"), "6.9M");
  assert.equal(formatCompactCount(1_250, "es"), "1,3 mil");
  assert.equal(formatCompactCount(6_900_000, "de"), "6,9 Mio.");
  assert.equal(formatCompactCount(6_900_000, "ru"), "6,9 млн");
  assert.equal(formatCompactCount(6_900_000, "pt-BR"), "6,9 mi");
});
