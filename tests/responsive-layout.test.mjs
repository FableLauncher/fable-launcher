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

test("all skin workspaces use the Browse preview grid at desktop and responsive sizes", async () => {
  const styles = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const desktopRule = styles.match(/\.app-shell \.skins-workspace\s*\{([^}]*)\}/)?.[1];
  const tabletRule = styles.match(/@media \(max-width: 960px\) \{[\s\S]*?\.app-shell \.skins-workspace\s*\{([^}]*)\}/)?.[1];
  const mobileRule = styles.match(/@media \(max-width: 680px\) \{\s*\.app-shell \.main-content > \.skins-page\s*\{[^}]*\}\s*\.app-shell \.skins-workspace\s*\{([^}]*)\}/)?.[1];

  assert.ok(desktopRule, "the shared skin workspace rule exists");
  assert.match(desktopRule, /grid-template-columns:\s*minmax\(280px,\s*29%\)\s+minmax\(0,\s*1fr\)/);
  assert.match(desktopRule, /gap:\s*12px/);
  assert.ok(tabletRule, "the shared tablet workspace rule exists");
  assert.doesNotMatch(tabletRule, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.ok(mobileRule, "the shared mobile workspace rule exists");
  assert.match(mobileRule, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test("instance Browse back navigation uses a secondary button above the heading", async () => {
  const browse = await readFile(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");

  assert.match(browse, /ArrowLeft/);
  assert.match(browse, /<div className="browse-heading">[\s\S]*instanceContext \?[\s\S]*<Button[\s\S]*variant="secondary"[\s\S]*icon=\{<ArrowLeft size=\{15\} \/\>\}[\s\S]*onClick=\{onExitInstanceContext\}/);
  assert.doesNotMatch(browse, /className="text-button"/);
});
