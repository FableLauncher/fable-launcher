// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const config = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));

function parseCsp(value) {
  return new Map(value.split(";").map((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name, sources];
  }));
}

test("production Tauri CSP permits required local and provider resources only", () => {
  const csp = config.app.security.csp;
  assert.equal(typeof csp, "string");
  const directives = parseCsp(csp);

  assert.deepEqual(directives.get("default-src"), ["'self'"]);
  assert.deepEqual(directives.get("script-src"), ["'self'"]);
  assert.deepEqual(directives.get("object-src"), ["'none'"]);
  assert.deepEqual(directives.get("frame-src"), ["'none'"]);
  assert.deepEqual(directives.get("base-uri"), ["'none'"]);
  assert.deepEqual(directives.get("form-action"), ["'none'"]);
  assert.ok(directives.get("connect-src").includes("https://api.modrinth.com"));
  assert.ok(directives.get("connect-src").includes("https://textures.minecraft.net"));
  assert.ok(directives.get("img-src").includes("https://cdn.modrinth.com"));
  assert.ok(directives.get("img-src").includes("https://textures.minecraft.net"));
  assert.ok(directives.get("img-src").includes("data:"));
  assert.ok(directives.get("img-src").includes("blob:"));
  assert.ok(directives.get("style-src-attr").includes("'unsafe-inline'"));
  assert.ok(!directives.get("script-src").includes("'unsafe-inline'"));
  assert.ok(!directives.get("script-src").includes("'unsafe-eval'"));
  assert.ok(![...directives.values()].some((sources) => sources.includes("*")));
});

test("development CSP permits only the local Vite HMR websocket in addition", () => {
  const production = parseCsp(config.app.security.csp);
  const development = parseCsp(config.app.security.devCsp);
  assert.ok(development.get("connect-src").includes("ws://localhost:1420"));
  assert.ok(!production.get("connect-src").includes("ws://localhost:1420"));
  assert.deepEqual(development.get("script-src"), ["'self'"]);
});