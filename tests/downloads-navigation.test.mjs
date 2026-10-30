import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("sidebar has one Downloads destination using the original Download icon", async () => {
  const sidebar = await readFile(new URL("../src/components/layout/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /import\s*\{[\s\S]*?\bDownload\b[\s\S]*?\}\s*from\s*"lucide-react"/);
  assert.equal((sidebar.match(/key: "downloads" as const, label: "Downloads", icon: Download/g) ?? []).length, 1);
  assert.doesNotMatch(sidebar, /Installation Queue|"installation-queue"|ListChecks/);
});

test("Downloads route renders the unified queue view", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const page = await readFile(new URL("../src/pages/Downloads.tsx", import.meta.url), "utf8");
  assert.match(app, /case "downloads":\s*return <Downloads/);
  assert.doesNotMatch(app, /case "installation-queue"|from "\.\/pages\/InstallationQueue"/);
  assert.match(page, /<h2>Downloads<\/h2>/);
  assert.match(page, /sectionJobs\.map\(renderJob\)/);
  assert.match(page, /title: "Active"/);
  assert.match(page, /title: "Completed"/);
  assert.match(page, /title: "Failed"/);
});

test("each Downloads card has one overall progress bar and no file detail", async () => {
  const page = await readFile(new URL("../src/pages/Downloads.tsx", import.meta.url), "utf8");
  assert.equal((page.match(/className="installation-queue-progress"/g) ?? []).length, 1);
  assert.match(page, /Overall progress \$\{progressLabel\(job\)\}/);
  assert.doesNotMatch(page, /currentFile|current_file|<progress/);
});
