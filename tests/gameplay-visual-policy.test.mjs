// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import {
  createVisualPolicy,
  deriveVisualMode,
} from "../src/features/gameplay/visualPolicy.ts";

test("deriveVisualMode keeps normal visible and taskbar minimize modes separate", () => {
  assert.equal(deriveVisualMode({ shown: true, minimized: false, teardownMode: "off" }), "visible");
  assert.equal(deriveVisualMode({ shown: true, minimized: true, teardownMode: "off" }), "minimized");
  assert.equal(deriveVisualMode({ shown: false, minimized: false, teardownMode: "off" }), "quiet");
});

test("generation-aware policy applies only the latest state and pauses once", () => {
  const policy = createVisualPolicy();
  let pauses = 0;
  let resumes = 0;
  let modes = [];

  policy.subscribe((mode) => modes.push(mode));
  policy.addPause("skin-preview", () => { pauses += 1; });
  policy.addResume("skin-preview", () => { resumes += 1; });

  policy.apply({ generation: 4, revision: 8, shown: false, minimized: false, teardownMode: "off" });
  policy.apply({ generation: 3, revision: 9, shown: true, minimized: false, teardownMode: "off" });
  assert.equal(pauses, 1);
  policy.apply({ generation: 4, revision: 9, shown: true, minimized: false, teardownMode: "off" });
  assert.equal(resumes, 1);
  assert.deepEqual(modes, ["visible", "quiet", "visible"]);

  policy.apply({ generation: 4, revision: 10, shown: false, minimized: false, teardownMode: "off" });
  policy.apply({ generation: 4, revision: 11, shown: false, minimized: false, teardownMode: "off" });
  assert.equal(pauses, 2);

  policy.dispose();
  assert.equal(resumes, 2);
});

test("component pause and resume callbacks remain independently idempotent", () => {
  const policy = createVisualPolicy();
  let paused = false;
  policy.addPause("carousel", () => { paused = true; });
  policy.addResume("carousel", () => { paused = false; });

  policy.apply({ generation: 1, revision: 1, shown: false, minimized: false, teardownMode: "off" });
  policy.apply({ generation: 1, revision: 2, shown: false, minimized: false, teardownMode: "off" });
  assert.equal(paused, true);

  policy.apply({ generation: 1, revision: 3, shown: true, minimized: false, teardownMode: "off" });
  policy.apply({ generation: 1, revision: 4, shown: true, minimized: false, teardownMode: "off" });
  assert.equal(paused, false);
});
