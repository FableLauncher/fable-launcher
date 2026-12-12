// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createElement } from "react";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

test("renders four localized source buttons with their source icons", async () => {
  const server = await createServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: { middlewareMode: true },
    appType: "custom",
  });

  try {
    const [{ ImportSourceDialog }, { initializeI18n }] = await Promise.all([
      server.ssrLoadModule("/src/components/instances/ImportSourceDialog.tsx"),
      server.ssrLoadModule("/src/i18n/index.ts"),
    ]);
    await initializeI18n("en");

    const markup = renderToStaticMarkup(createElement(ImportSourceDialog, {
      isOpen: true,
      onClose: () => {},
      onSelect: () => {},
    }));
    const buttons = [...markup.matchAll(/<button\b[^>]*data-import-source="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)];

    assert.deepEqual(buttons.map(([, source]) => source), ["computer", "official", "curseforge", "modrinth"]);
    assert.match(markup, />Import<\/h3>/);
    assert.match(markup, /Choose where you want to import from/);
    assert.match(markup, /Choose from computer/);
    assert.match(markup, /Import a modpack or supported file from your computer/);
    assert.match(markup, /Official launcher/);
    assert.match(markup, /Bring profiles over from the official launcher/);
    assert.match(markup, /CurseForge app/);
    assert.match(markup, /Bring instances over from the CurseForge app/);
    assert.match(markup, /Modrinth app/);
    assert.match(markup, /Bring instances over from the Modrinth App/);
    const iconFor = (body) => body.match(/<span class="import-source-icon"[^>]*>([\s\S]*?)<\/span>/)?.[1] ?? "";
    const icons = buttons.map(([, , body]) => iconFor(body));
    assert.ok(icons[0].includes("<svg"));
    assert.match(icons[1], /<img\b[^>]*minecraft-launcher/);
    assert.match(icons[2], /<img\b[^>]*curseforge/);
    assert.match(icons[3], /<img\b[^>]*modrinth/);
    assert.ok(buttons.every(([, source, body]) => (body.match(/<svg\b/g) ?? []).length === (source === "computer" ? 2 : 1)));

    const theme = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
    const modalSurface = theme.match(/\.app-shell \.modal-backdrop \.import-source-modal\s*\{([^}]+)\}/)?.[1];
    assert.ok(modalSurface);
    assert.match(modalSurface, /border-color:\s*var\(--border-subtle\)/);
    assert.match(modalSurface, /background-color:\s*var\(--surface-void\)/);
    assert.match(modalSurface, /box-shadow:\s*var\(--shadow-dialog\)/);
  } finally {
    await server.close();
  }
});

test("keeps the source chooser within compact modal dimensions", async () => {
  const theme = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const modalRule = theme.match(/\.app-shell \.import-source-modal\s*\{([^}]+)\}/)?.[1] ?? "";
  const optionRule = theme.match(/\.import-source-option\s*\{([^}]+)\}/)?.[1] ?? "";

  assert.match(modalRule, /width:\s*min\(680px,/);
  assert.match(modalRule, /max-height:\s*min\(760px,/);
  assert.match(optionRule, /min-height:\s*74px/);
});

test("gives the launcher profile list a bounded modal height for flex layout", async () => {
  const theme = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const component = await readFile(new URL("../src/components/instances/InstanceImportDialog.tsx", import.meta.url), "utf8");
  const profileModalRule = theme.match(/\.app-shell \.library-import-modal-profiles\s*\{([^}]+)\}/)?.[1] ?? "";
  const profileStepClass = component.match(/className=\{`library-import-modal\$\{([^}]+)\}`\}/)?.[1] ?? "";
  const listRules = [...theme.matchAll(/\.library-import-profile-list\s*\{([^}]+)\}/g)];
  const listRule = listRules.at(-1)?.[1] ?? "";

  assert.match(profileStepClass, /mode === "launcher" && step === "profiles"/);
  assert.match(profileModalRule, /height:\s*min\(760px,\s*calc\(100dvh\s*-\s*36px\)\)/);
  assert.match(listRule, /overflow-y:\s*auto/);
});

test("keeps long importer steps scrollable and uses reduced-motion-aware entry tokens", async () => {
  const theme = await readFile(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const component = await readFile(new URL("../src/components/instances/InstanceImportDialog.tsx", import.meta.url), "utf8");
  const stepRule = theme.match(/\.library-import-step-panel\s*\{([^}]+)\}/)?.[1] ?? "";
  const scrollRule = theme.match(/\.library-import-step-scroll\s*\{([^}]+)\}/)?.[1] ?? "";
  const profileRule = theme.match(/\.library-import-profile-list > \.library-import-profile-row:nth-child\(-n \+ 8\)\s*\{([^}]+)\}/)?.[1] ?? "";

  assert.match(component, /className="library-import-step-panel"/);
  assert.match(component, /className="library-import-step-scroll"/);
  assert.match(stepRule, /animation:\s*fable-content-enter var\(--fable-motion-duration-fast\) var\(--fable-motion-easing-standard\) both/);
  assert.match(scrollRule, /min-height:\s*0/);
  assert.match(scrollRule, /overflow-y:\s*auto/);
  assert.match(profileRule, /animation:\s*fable-content-enter var\(--fable-motion-duration-fast\) var\(--fable-motion-easing-standard\) both/);
  assert.match(theme, /\.app-shell \.library-import-modal\s*\{[^}]*max-height:\s*min\(760px,\s*calc\(100dvh\s*-\s*36px\)\)/s);
  assert.match(theme, /@media \(max-height: 640px\)[\s\S]*?\.library-import-dropzone\s*\{[^}]*min-height:\s*180px/);
});

test("renders launcher profile metadata, destination name, disabled state, and shared-directory guidance", async () => {
  const server = await createServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: { middlewareMode: true },
    appType: "custom",
  });

  try {
    const [{ LauncherProfileRow }, { initializeI18n }] = await Promise.all([
      server.ssrLoadModule("/src/components/instances/LauncherProfileRow.tsx"),
      server.ssrLoadModule("/src/i18n/index.ts"),
    ]);
    await initializeI18n("en");
    const profile = {
      profileId: "profile-1",
      sourceDirectory: "C:\\fixtures",
      name: "Skyblock",
      icon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=",
      minecraftVersion: "1.20.1",
      loader: "Forge",
      loaderVersion: "47.2.0",
      sourcePath: "C:\\fixtures\\Skyblock",
      supported: true,
      reason: null,
      sharedDirectory: true,
      sharedDirectoryHint: "C:\\fixtures\\shared",
      fileCount: 3,
      totalBytes: 2048,
    };
    const markup = renderToStaticMarkup(createElement(LauncherProfileRow, {
      profile,
      selected: true,
      disabled: true,
      disabledReason: "This profile cannot be imported.",
      destinationName: "Skyblock (2)",
      sharedDirectory: true,
      onSelectionChange: () => {},
    }));

    assert.match(markup, /<label[^>]*><input type="checkbox"/);
    assert.doesNotMatch(markup, /<input[^>]*aria-label=/);
    assert.match(markup, /Skyblock/);
    assert.match(markup, /<img[^>]*src="data:image\/png;base64,/);
    assert.match(markup, /Minecraft 1\.20\.1/);
    assert.match(markup, /Forge 47\.2\.0/);
    assert.match(markup, /Skyblock \(2\)/);
    assert.match(markup, /Fable instance name/);
    assert.match(markup, /disabled=""/);
    assert.match(markup, /checked=""/);
    assert.match(markup, /Shares a game directory with another profile/);
  } finally {
    await server.close();
  }
});

test("renders only actual imported instances and per-profile failures in the result view", async () => {
  const server = await createServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: { middlewareMode: true },
    appType: "custom",
  });

  try {
    const [{ LauncherImportResults }, { initializeI18n }] = await Promise.all([
      server.ssrLoadModule("/src/components/instances/LauncherImportResults.tsx"),
      server.ssrLoadModule("/src/i18n/index.ts"),
    ]);
    await initializeI18n("en");
    const markup = renderToStaticMarkup(createElement(LauncherImportResults, {
      instances: [{
        id: "instance-1",
        name: "Skyblock",
        minecraftVersion: "1.20.1",
        loader: "Forge",
        loaderVersion: "47.2.0",
      }],
      failures: [{
        profileId: "profile-2",
        profileName: "Broken Pack",
        message: "The profile metadata is invalid.",
      }],
      warnings: [],
      onOpenInstance: () => {},
      onBackToProfiles: () => {},
      onReturnToInstances: () => {},
    }));

    assert.match(markup, /Skyblock/);
    assert.match(markup, /Imported instances/);
    assert.match(markup, /Minecraft 1\.20\.1/);
    assert.match(markup, /Forge 47\.2\.0/);
    assert.match(markup, /Broken Pack/);
    assert.match(markup, /The profile metadata is invalid\./);
    assert.match(markup, /Open instance/);
    assert.match(markup, /Back to profiles/);
    assert.match(markup, /Return to Instances/);
    assert.equal((markup.match(/class="library-import-result-instance"/g) ?? []).length, 1);
    const success = markup.match(/<article class="library-import-result-instance"[\s\S]*?<\/article>/)?.[0] ?? "";
    assert.doesNotMatch(success, /Broken Pack/);
  } finally {
    await server.close();
  }
});
