// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("sidebar has one Downloads destination using the original Download icon", async () => {
  const sidebar = await readFile(new URL("../src/components/layout/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /import\s*\{[\s\S]*?\bDownload\b[\s\S]*?\}\s*from\s*"lucide-react"/);
  assert.equal((sidebar.match(/key: "downloads" as const, labelKey: "downloads", icon: Download/g) ?? []).length, 1);
  assert.doesNotMatch(sidebar, /Installation Queue|"installation-queue"|ListChecks/);
});

test("sidebar navigation labels use one visual tooltip source", async () => {
  const sidebar = await readFile(new URL("../src/components/layout/Sidebar.tsx", import.meta.url), "utf8");
  const theme = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const tooltipRule = theme.match(/\.app-shell \.sidebar :is\(\.nav-button, \.profile-avatar, \.notification-center-trigger\)\[data-tooltip\]::after\s*\{([^}]+)\}/s)?.[1] ?? "";
  assert.match(sidebar, /aria-label=\{key === "downloads"[\s\S]*?: label\}/);
  assert.match(sidebar, /data-tooltip=\{label\}/);
  assert.doesNotMatch(sidebar, /title=\{label\}/);
  assert.match(tooltipRule, /var\(--fable-motion-duration-normal\)/);
});

test("Settings is included in the primary navigation landmark", async () => {
  const sidebar = await readFile(new URL("../src/components/layout/Sidebar.tsx", import.meta.url), "utf8");
  const theme = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const navigation = sidebar.match(/<nav className="sidebar-nav"[\s\S]*?>([\s\S]*?)<\/nav>/)?.[1] ?? "";
  const navigationLayout = theme.match(/\.app-shell\[data-page\] \.sidebar-nav\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(navigation, /onClick=\{\(\) => onNavigate\("settings"\)\}/);
  assert.match(navigationLayout, /flex:\s*1 1 auto/);
});

test("Downloads route renders the unified queue view", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const page = await readFile(new URL("../src/pages/Downloads.tsx", import.meta.url), "utf8");
  assert.match(app, /case "downloads":\s*return <Downloads/);
  assert.doesNotMatch(app, /case "installation-queue"|from "\.\/pages\/InstallationQueue"/);
  assert.match(page, /<h2>\{t\("page\.title"\)\}<\/h2>/);
  assert.match(page, /sectionJobs\.map\(renderJob\)/);
  assert.match(page, /key: "active"/);
  assert.match(page, /key: "completed"/);
  assert.match(page, /key: "failed"/);
});

test("Downloads localizes queue states and does not render backend prose directly", async () => {
  const page = await readFile(new URL("../src/pages/Downloads.tsx", import.meta.url), "utf8");

  assert.match(page, /useTranslation\("downloads"\)/);
  assert.match(page, /statusKeys\[job\.status\]/);
  assert.match(page, /installationErrorKey\(job\.error, job\.status\)/);
  assert.doesNotMatch(page, /conciseInstallationError\(job\.error\)/);
});

test("each Downloads card has one overall progress bar and no file detail", async () => {
  const page = await readFile(new URL("../src/pages/Downloads.tsx", import.meta.url), "utf8");
  assert.equal((page.match(/className="installation-queue-progress"/g) ?? []).length, 1);
  assert.match(page, /role="progressbar"/);
  assert.match(page, /aria-valuemin=\{0\}/);
  assert.match(page, /aria-valuemax=\{100\}/);
  assert.match(page, /aria-valuenow=\{progressValue\}/);
  assert.match(page, /const progressValue = Math\.max\(0, Math\.min\(100, job\.progress\.percentage\)\)/);
  assert.match(page, /aria-label=\{t\("progress\.overall", \{ percentage \}\)\}/);
  assert.doesNotMatch(page, /currentFile|current_file|<progress/);
});

test("Downloads uses real progress with shared timing and animates queue state replacement", async () => {
  const page = await readFile(new URL("../src/pages/Downloads.tsx", import.meta.url), "utf8");
  const stylesheet = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  const progress = stylesheet.match(/\.installation-queue-progress > div\s*\{([^}]+)\}/s)?.[1] ?? "";
  const job = stylesheet.match(/\.installation-queue-job\s*\{([^}]+)\}/s)?.[1] ?? "";
  const empty = stylesheet.match(/\.installation-queue-empty\s*\{([^}]+)\}/s)?.[1] ?? "";

  assert.match(page, /const progressValue = Math\.max\(0, Math\.min\(100, job\.progress\.percentage\)\)/);
  assert.match(page, /width: `\$\{progressValue\}%`/);
  assert.match(progress, /transition:\s*width var\(--fable-motion-duration-normal\) var\(--fable-motion-easing-standard\)/);
  assert.match(job, /animation:\s*fable-content-enter var\(--fable-motion-duration-fast\) var\(--fable-motion-easing-standard\) both/);
  assert.match(empty, /animation:\s*fable-content-enter var\(--fable-motion-duration-fast\) var\(--fable-motion-easing-standard\) both/);
});
