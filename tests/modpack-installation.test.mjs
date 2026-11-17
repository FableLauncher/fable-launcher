// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Project Details sends the selected modpack version into the unified queue", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const details = await readFile(new URL("../src/components/content/ProjectDetails.tsx", import.meta.url), "utf8");

  assert.match(details, /onCreateModpackInstance\(project,\s*selectedVersion\.id\)/);
  assert.match(app, /const createModpackInstance = async \(project: ContentProject, versionId: string\)[\s\S]*?enqueueModpackJob\(project, versionId, true\)/);
  assert.doesNotMatch(app, /createModpackInstanceInternal/);
});

test("Project Details view, tabs, and conditional content use shared motion tokens", async () => {
  const details = await readFile(new URL("../src/components/content/ProjectDetails.tsx", import.meta.url), "utf8");
  const stylesheet = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  const page = stylesheet.match(/\.project-details-page\s*\{([^}]+)\}/s)?.[1] ?? "";
  const tabs = stylesheet.match(/\.project-details-tabs button\s*\{([^}]+)\}/s)?.[1] ?? "";

  assert.match(details, /className="project-details-content/);
  assert.match(details, /className="project-details-state/);
  assert.match(page, /animation:\s*fable-content-enter/);
  assert.match(stylesheet, /\.project-details-content\s*\{[^}]+animation:\s*fable-content-enter/s);
  assert.match(tabs, /transition:\s*color var\(--transition-control\), background-color var\(--transition-control\), border-color var\(--transition-control\)/);
});

test("modpack instance creation and installation remain one queued job", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(app, /const enqueueModpackJob =[\s\S]*?kind: "modpack"/);
  assert.match(app, /execution\.setTarget\(instance\.id\)/);
  assert.match(app, /install_modpack_into_instance/);
  assert.match(app, /execution\.setVersion\(versionId\)/);
});
