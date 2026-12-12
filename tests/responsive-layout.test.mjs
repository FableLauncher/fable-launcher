// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("main content resets to the top when navigating between pages", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(app, /useLayoutEffect\(\(\) => \{\s*if \(mainContentRef\.current\) mainContentRef\.current\.scrollTop = 0;\s*\}, \[activePage\]\);/);
  assert.match(app, /<main ref=\{mainContentRef\} className="main-content">/);
});
