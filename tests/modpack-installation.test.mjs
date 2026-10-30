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

test("modpack instance creation and installation remain one queued job", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(app, /const enqueueModpackJob =[\s\S]*?kind: "modpack"/);
  assert.match(app, /execution\.setTarget\(instance\.id\)/);
  assert.match(app, /install_modpack_into_instance/);
  assert.match(app, /execution\.setVersion\(versionId\)/);
});
