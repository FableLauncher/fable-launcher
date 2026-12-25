// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

function extractCssBlock(source, openingBraceIndex) {
  let depth = 0;
  for (let index = openingBraceIndex; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(openingBraceIndex + 1, index);
  }
  return "";
}

test("main content restores its saved scroll position once and resets on later navigation", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(app, /if \(restoration && !restorationScrollAppliedRef\.current\) \{\s*restorationScrollAppliedRef\.current = true;\s*return restoreMainScrollPosition\(\s*mainContentRef\.current,\s*restoration\.snapshot\.route\.mainScrollTop,\s*\);\s*\}/);
  assert.match(app, /mainContentRef\.current\.scrollTop = 0;\s*\}, \[activePage, restoration\]\);/);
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

test("Browse category tabs stay on one row beside search at desktop widths", async () => {
  const styles = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const toolbarRule = styles.match(/\.app-shell\[data-page="browse"\] \.browse-toolbar\s*\{([^}]*)\}/)?.[1];
  const tabsRule = styles.match(/\.app-shell\[data-page="browse"\] \.browse-toolbar \.tab-row\s*\{([^}]*)\}/)?.[1];

  assert.ok(toolbarRule, "Browse needs a balanced desktop toolbar");
  assert.match(toolbarRule, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(320px,\s*44%\)/);
  assert.ok(tabsRule, "Browse categories need a single-line tab rail");
  assert.match(tabsRule, /flex-wrap:\s*nowrap/);
  assert.match(tabsRule, /overflow-x:\s*auto/);
});

test("Accounts balances profile and account types on desktop and stacks them on narrow layouts", async () => {
  const styles = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const desktopRule = styles.match(/\.app-shell \.account-grid\s*\{([^}]*)\}/)?.[1];
  const accountListRule = styles.match(/\.app-shell \.account-list\s*\{([^}]*)\}/)?.[1];
  const metadataRule = styles.match(/\.app-shell \.account-meta-block\s*\{([^}]*)\}/)?.[1];
  const metadataValueRule = styles.match(/\.app-shell \.account-meta-block strong\s*\{([^}]*)\}/)?.[1];
  const accountHeaderRule = styles.match(/\.app-shell \.account-card-header\s*\{([^}]*)\}/)?.[1];
  const activeAccountRule = styles.match(/\.app-shell \.account-card\.active\s*\{([^}]*)\}/)?.[1];
  const narrowRule = [...styles.matchAll(/@media \(max-width: 960px\)\s*\{/g)]
    .map((match) => {
      const openingBraceIndex = match.index + match[0].lastIndexOf("{");
      return extractCssBlock(styles, openingBraceIndex)
        .match(/\.app-shell \.account-grid\s*\{([^}]*)\}/)?.[1];
    })
    .find(Boolean);

  assert.ok(desktopRule, "Accounts needs a page-specific desktop layout");
  assert.match(desktopRule, /grid-template-columns:\s*minmax\(0,\s*0\.9fr\)\s+minmax\(0,\s*1\.1fr\)/);
  assert.ok(accountListRule, "account types need consistent internal spacing");
  assert.match(accountListRule, /display:\s*grid/);
  assert.match(accountListRule, /gap:\s*var\(--space-3\)/);
  assert.ok(metadataRule, "account metadata needs aligned label and value columns");
  assert.match(metadataRule, /display:\s*grid/);
  assert.match(metadataRule, /grid-template-columns:\s*minmax\(0,\s*0\.35fr\)\s+minmax\(0,\s*0\.65fr\)/);
  assert.ok(metadataValueRule, "long identifiers must not overflow their value column");
  assert.match(metadataValueRule, /overflow-wrap:\s*anywhere/);
  assert.ok(accountHeaderRule, "account-type cards need a shared header alignment");
  assert.match(accountHeaderRule, /display:\s*flex/);
  assert.match(accountHeaderRule, /align-items:\s*center/);
  assert.ok(activeAccountRule, "the current account needs a distinct selected state");
  assert.match(activeAccountRule, /border-color:\s*color-mix\(in srgb, var\(--accent\) 55%, white\)/);
  assert.match(activeAccountRule, /background:\s*color-mix\(in srgb, var\(--accent\) 8%, var\(--surface-card\)\)/);
  assert.ok(narrowRule, "Accounts needs a narrow-layout rule");
  assert.match(narrowRule, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});
