// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { formatCompactCount } from "../src/features/content/format.ts";

test("compact content counts always use English thousands and millions", () => {
  assert.equal(formatCompactCount(950), "950");
  assert.equal(formatCompactCount(1_250), "1.3K");
  assert.equal(formatCompactCount(18_000_000), "18M");
  assert.equal(formatCompactCount(6_900_000), "6.9M");
});
