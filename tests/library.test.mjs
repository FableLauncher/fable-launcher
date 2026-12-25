// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  availableLibraryLoaders,
  availableLibraryVersions,
  EMPTY_LIBRARY_FILTERS,
  filterAndSortInstances,
  preserveNewerInstanceOrganization,
  withoutInstance,
  withoutInstanceOrganization,
} from "../src/features/instances/library.ts";

test("Instances renders one Import action", async () => {
  const server = await createServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: { middlewareMode: true },
    appType: "custom",
  });

  try {
    const [{ Instances }, { initializeI18n }] = await Promise.all([
      server.ssrLoadModule("/src/pages/Instances.tsx"),
      server.ssrLoadModule("/src/i18n/index.ts"),
    ]);
    await initializeI18n("en");

    const markup = renderToStaticMarkup(createElement(Instances, {
      instances: [],
      groups: [],
      organization: {},
      onSaveGroups: async () => {},
      selectedInstanceId: null,
      launchStates: {},
      isLoading: true,
      onSelectInstance: () => {},
      onLaunch: () => {},
      onStop: () => {},
      onCreate: () => {},
      onImport: () => {},
      onInstall: () => {},
      onMore: () => {},
      onInstanceAction: () => {},
      onGroupMembershipChange: () => {},
    }));
    const importButtons = [...markup.matchAll(/<button\b[^>]*class="library-control library-import"[^>]*>([\s\S]*?)<\/button>/g)];

    assert.equal(importButtons.length, 1);
    assert.match(importButtons[0][1], /Import/);
  } finally {
    await server.close();
  }
});

function instance(id, name, options = {}) {
  return {
    id,
    name,
    minecraftVersion: options.version ?? "1.21.1",
    loader: options.loader ?? "vanilla",
    loaderVersion: null,
    javaPath: null,
    javaVersion: null,
    memoryMin: 2048,
    memoryMax: 4096,
    gameDirectory: `C:/Games/${id}`,
    createdAt: options.createdAt ?? 1,
    lastPlayed: options.lastPlayed ?? null,
    icon: null,
    status: options.status ?? "ready",
    jvmArgs: [],
    installedContent: [],
    settings: {},
  };
}

test("Library tile details expose a keyboard target without turning action buttons into nested controls", async () => {
  const server = await createServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: { middlewareMode: true },
    appType: "custom",
  });

  try {
    const [{ InstanceCard }, { initializeI18n }] = await Promise.all([
      server.ssrLoadModule("/src/components/instances/InstanceCard.tsx"),
      server.ssrLoadModule("/src/i18n/index.ts"),
    ]);
    const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
    await initializeI18n("en");

    const markup = renderToStaticMarkup(createElement(InstanceCard, {
      instance: instance("preview", "Preview Instance"),
      libraryTile: true,
      onOpenDetails: () => {},
      onSelect: () => {},
      onPlay: () => {},
      onStop: () => {},
      onInstall: () => {},
      onMore: () => {},
    }));
    const cardOpen = markup.match(/<article class="library-instance-card[^>]*>/)?.[0] ?? "";
    const detailsTarget = markup.match(/<div class="library-instance-copy"[^>]*>/)?.[0] ?? "";

    assert.ok(cardOpen, "the rendered instance tile exists");
    assert.doesNotMatch(cardOpen, /role="button"|tabindex="0"/);
    assert.match(detailsTarget, /role="button"/);
    assert.match(detailsTarget, /tabindex="0"/);
    assert.match(markup, /<button type="button" class="library-instance-play(?: [^"]*)?"/);
    assert.match(theme, /\.app-shell \.library-instance-card:focus-within\s*\{[^}]*outline:\s*2px solid color-mix\(in srgb, var\(--accent\) 50%, white\)/s);
  } finally {
    await server.close();
  }
});

const noOrganization = {};
const noGroups = [];

test("newly mounted Library cards and rows enter with reduced-motion-aware compositor motion", () => {
  const instanceCard = readFileSync(new URL("../src/components/instances/InstanceCard.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const foundation = readFileSync(new URL("../src/features/motion/foundation.css", import.meta.url), "utf8");
  const entryRules = theme.match(/\.app-shell\[data-page="instances"\] \.library-instance-grid > \.library-instance-card,\s*\.app-shell\[data-page="instances"\] \.instance-grid > \.instance-card,\s*\.app-shell\[data-page="instances"\] \.instance-list > \.instance-row\s*\{[^}]+\}/s)?.[0] ?? "";
  const keyframe = foundation.match(/@keyframes fable-content-enter\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";

  assert.match(instanceCard, /library-instance-card/);
  assert.match(instanceCard, /className=\{`instance-row/);
  assert.match(entryRules, /library-instance-card/);
  assert.match(entryRules, /instance-card/);
  assert.match(entryRules, /instance-row/);
  assert.match(entryRules, /animation: fable-content-enter var\(--fable-motion-duration-fast\)/);
  assert.match(keyframe, /opacity:\s*0/);
  assert.match(keyframe, /transform:\s*translate3d\(/);
  assert.doesNotMatch(keyframe, /width|height|grid-template/);
});

test("nested instance-card controls do not trigger details from keyboard events", () => {
  const instanceCard = readFileSync(new URL("../src/components/instances/InstanceCard.tsx", import.meta.url), "utf8");
  const handlers = [...instanceCard.matchAll(/onKeyDown=\{onOpenDetails \? \(event\) => \{([\s\S]*?)\} : undefined\}/g)];

  assert.equal(handlers.length, 3);
  assert.match(handlers[0][1], /event\.key !== "Enter" && event\.key !== " "/);
  assert.match(handlers[0][1], /event\.stopPropagation\(\)/);
  for (const [, handler] of handlers.slice(1)) {
    assert.match(handler, /if \(event\.target !== event\.currentTarget\) return;/);
  }
});

test("search, group, loader, version, status, and sorting combine", () => {
  const instances = [
    instance("one", "PvP Fabric", { loader: "fabric", version: "1.21.1", lastPlayed: 100 }),
    instance("two", "PvP Forge", { loader: "forge", version: "1.21.1", lastPlayed: 200 }),
    instance("three", "PvP Old", { loader: "fabric", version: "1.20.1", status: "not_installed", lastPlayed: 300 }),
  ];
  const organization = { one: { groupId: "pvp", pinned: false }, two: { groupId: "pvp", pinned: true } };
  const result = filterAndSortInstances(instances, "PvP", "pvp", {
    loader: "fabric", minecraftVersion: "1.21.1", status: "installed",
  }, "lastPlayed", "desc", [{ id: "pvp", name: "PvP" }], organization);
  assert.deepEqual(result.map((item) => item.id), ["one"]);
});

test("All and No group selections include the expected instances", () => {
  const instances = [instance("one", "One"), instance("two", "Two")];
  const organization = { two: { groupId: "mods", pinned: false } };
  const all = filterAndSortInstances(instances, "", "all", EMPTY_LIBRARY_FILTERS, "name", "asc", [{ id: "mods", name: "Mods" }], organization);
  const ungrouped = filterAndSortInstances(instances, "", "no-group", EMPTY_LIBRARY_FILTERS, "name", "asc", [{ id: "mods", name: "Mods" }], organization);
  assert.deepEqual(all.map((item) => item.id), ["one", "two"]);
  assert.deepEqual(ungrouped.map((item) => item.id), ["one"]);
});

test("instances may belong to multiple groups while Ungrouped remains exclusive", () => {
  const instances = [instance("one", "One"), instance("two", "Two"), instance("three", "Three")];
  const groups = [{ id: "pvp", name: "PvP" }, { id: "fabric", name: "Fabric" }];
  const organization = {
    one: { groupIds: ["pvp", "fabric"], pinned: false },
    two: { groupIds: ["fabric"], pinned: false },
  };
  const inPvP = filterAndSortInstances(instances, "", "pvp", EMPTY_LIBRARY_FILTERS, "name", "asc", groups, organization);
  const inFabric = filterAndSortInstances(instances, "", "fabric", EMPTY_LIBRARY_FILTERS, "name", "asc", groups, organization);
  const ungrouped = filterAndSortInstances(instances, "", "no-group", EMPTY_LIBRARY_FILTERS, "name", "asc", groups, organization);
  const all = filterAndSortInstances(instances, "", "all", EMPTY_LIBRARY_FILTERS, "name", "asc", groups, organization);
  assert.deepEqual(inPvP.map((item) => item.id), ["one"]);
  assert.deepEqual(inFabric.map((item) => item.id), ["one", "two"]);
  assert.deepEqual(ungrouped.map((item) => item.id), ["three"]);
  assert.deepEqual(all.map((item) => item.id), ["one", "three", "two"]);
});

test("name direction changes order while pinned instances stay first", () => {
  const instances = [instance("one", "Zulu"), instance("two", "Alpha"), instance("three", "Middle")];
  const organization = { three: { groupId: null, pinned: true } };
  const ascending = filterAndSortInstances(instances, "", "all", EMPTY_LIBRARY_FILTERS, "name", "asc", noGroups, organization);
  const descending = filterAndSortInstances(instances, "", "all", EMPTY_LIBRARY_FILTERS, "name", "desc", noGroups, organization);
  assert.deepEqual(ascending.map((item) => item.name), ["Middle", "Alpha", "Zulu"]);
  assert.deepEqual(descending.map((item) => item.name), ["Middle", "Zulu", "Alpha"]);
});

test("available loader and version filters come from instance data", () => {
  const instances = [instance("one", "One", { loader: "fabric", version: "1.20.1" }), instance("two", "Two", { loader: "vanilla", version: "1.21.8" })];
  assert.deepEqual(availableLibraryLoaders(instances), ["fabric", "vanilla"]);
  assert.deepEqual(availableLibraryVersions(instances), ["1.21.8", "1.20.1"]);
});

const libraryGroups = [
  { id: "latest-release", name: "Latest Release" },
  { id: "latest-snapshot", name: "Latest Snapshot" },
  { id: "custom", name: "Custom" },
];

function memberships(groupIds = [], options = {}) {
  return { groupIds, groupId: groupIds[0] ?? null, pinned: options.pinned ?? false, favorite: options.favorite ?? false };
}

function deleteFromLibrary(instances, organization, id) {
  return {
    instances: withoutInstance(instances, id),
    organization: withoutInstanceOrganization(organization, id),
  };
}

test("deleting Ungrouped leaves Latest Release, Latest Snapshot, and custom members grouped", () => {
  const instances = [
    instance("ungrouped", "Ungrouped Instance"),
    instance("release", "Latest Release Instance"),
    instance("snapshot", "Latest Snapshot Instance"),
    instance("custom", "Custom Instance"),
  ];
  const organization = {
    release: memberships(["latest-release"], { pinned: true }),
    snapshot: memberships(["latest-snapshot"], { favorite: true }),
    custom: memberships(["custom"]),
  };
  const originalSurvivors = instances.slice(1).map((item) => structuredClone(item));

  const remaining = deleteFromLibrary(instances, organization, "ungrouped");

  assert.deepEqual(remaining.instances, originalSurvivors);
  assert.deepEqual(remaining.organization, organization);
  for (const [groupId, expectedId] of [
    ["latest-release", "release"],
    ["latest-snapshot", "snapshot"],
    ["custom", "custom"],
  ]) {
    const grouped = filterAndSortInstances(remaining.instances, "", groupId, EMPTY_LIBRARY_FILTERS, "name", "asc", libraryGroups, remaining.organization);
    assert.deepEqual(grouped.map((item) => item.id), [expectedId]);
  }
  assert.deepEqual(
    filterAndSortInstances(remaining.instances, "", "no-group", EMPTY_LIBRARY_FILTERS, "name", "asc", libraryGroups, remaining.organization),
    [],
  );
});

test("deleting from built-in or custom groups preserves all other memberships", () => {
  const instances = [instance("release-delete", "Delete Release"), instance("custom-delete", "Delete Custom"), instance("custom-keep", "Keep Custom")];
  const organization = {
    "release-delete": memberships(["latest-release"]),
    "custom-delete": memberships(["custom"], { pinned: true, favorite: true }),
    "custom-keep": memberships(["custom"]),
  };

  const afterBuiltInDelete = deleteFromLibrary(instances, organization, "release-delete");
  assert.deepEqual(afterBuiltInDelete.organization, {
    "custom-delete": organization["custom-delete"],
    "custom-keep": organization["custom-keep"],
  });
  const afterCustomDelete = deleteFromLibrary(afterBuiltInDelete.instances, afterBuiltInDelete.organization, "custom-delete");
  assert.deepEqual(afterCustomDelete.instances.map((item) => item.id), ["custom-keep"]);
  assert.deepEqual(afterCustomDelete.organization, { "custom-keep": organization["custom-keep"] });
});

test("move then delete retains the moved membership and instance metadata", () => {
  const instances = [instance("moved", "Moved", { version: "1.20.1", loader: "fabric", createdAt: 123 }), instance("deleted", "Delete")];
  const moved = { ...instances[0], gameDirectory: "D:/Minecraft/Moved", javaVersion: 21 };
  const organization = { moved: memberships(["custom"], { pinned: true, favorite: true }) };

  const remaining = deleteFromLibrary([moved, instances[1]], organization, "deleted");

  assert.deepEqual(remaining.instances, [moved]);
  assert.equal(remaining.instances[0].id, "moved");
  assert.deepEqual(remaining.organization.moved.groupIds, ["custom"]);
  assert.equal(remaining.organization.moved.pinned, true);
  assert.equal(remaining.organization.moved.favorite, true);
});

test("sequential deletion and reload do not drift memberships or remove empty groups", () => {
  const groups = [...libraryGroups, { id: "empty", name: "Empty Group" }];
  const instances = [
    instance("first", "First"),
    instance("second", "Second"),
    instance("third", "Third"),
  ];
  const organization = {
    second: memberships(["custom"]),
    third: memberships(["latest-release", "latest-snapshot"]),
  };

  const afterFirst = deleteFromLibrary(instances, organization, "first");
  const afterSecond = deleteFromLibrary(afterFirst.instances, afterFirst.organization, "second");
  const persisted = JSON.parse(JSON.stringify({ groups, instances: afterSecond.instances, organization: afterSecond.organization }));
  const reloaded = JSON.parse(JSON.stringify(persisted));

  assert.deepEqual(reloaded.groups, groups);
  assert.deepEqual(reloaded.instances.map((item) => item.id), ["third"]);
  assert.deepEqual(reloaded.organization, { third: memberships(["latest-release", "latest-snapshot"]) });
});

test("a stale group-save response cannot restore a deleted instance or overwrite a newer move", () => {
  const savedResponse = {
    deleted: memberships([]),
    moved: memberships(["latest-release"]),
  };
  const latestLocal = {
    moved: memberships(["custom"], { pinned: true }),
  };
  const merged = preserveNewerInstanceOrganization(
    savedResponse,
    latestLocal,
    new Map([["deleted", 2], ["moved", 4]]),
    new Map([["deleted", 3], ["moved", 5]]),
  );

  assert.deepEqual(merged, { moved: memberships(["custom"], { pinned: true }) });
});
