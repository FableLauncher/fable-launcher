// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { bestCompatibleVersion, compatibleVersionForInstance } from "../src/features/content/compatibility.ts";

function instance(overrides = {}) {
  return {
    id: "instance-1",
    name: "Test instance",
    minecraftVersion: "1.21.1",
    loader: "fabric",
    status: "ready",
    installedContent: [],
    ...overrides,
  };
}

function version(overrides = {}) {
  return {
    id: "version-1",
    projectId: "project-1",
    name: "Version 1",
    versionNumber: "1.0.0",
    gameVersions: ["1.21.1"],
    loaders: ["fabric"],
    files: [{ filename: "content.jar", url: "https://example.test/content.jar", primary: true, size: 1, sha1: null }],
    versionType: "release",
    changelog: null,
    dependencies: [],
    publishedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

test("mods require a matching Minecraft version and loader", () => {
  assert.ok(bestCompatibleVersion([version()], "mod", instance()));
  assert.equal(bestCompatibleVersion([version({ loaders: ["forge"] })], "mod", instance()), null);
  assert.equal(bestCompatibleVersion([version({ gameVersions: ["1.20.1"] })], "mod", instance()), null);
  assert.ok(bestCompatibleVersion([version({ loaders: ["minecraft"] })], "mod", instance({ loader: "vanilla" })));
});

test("resource packs and shaders match Minecraft version without loader restrictions", () => {
  const zipVersion = version({ files: [{ filename: "content.zip", url: "https://example.test/content.zip", primary: true, size: 1, sha1: null }] });
  assert.ok(bestCompatibleVersion([zipVersion], "resourcepack", instance({ loader: "forge" })));
  assert.ok(bestCompatibleVersion([zipVersion], "shader", instance({ loader: "quilt" })));
  assert.equal(bestCompatibleVersion([version({ ...zipVersion, gameVersions: ["1.20.1"] })], "resourcepack", instance()), null);
});

test("data packs require their datapack marker and matching Minecraft version", () => {
  const zipVersion = version({ files: [{ filename: "content.zip", url: "https://example.test/content.zip", primary: true, size: 1, sha1: null }] });
  assert.ok(bestCompatibleVersion([version({ ...zipVersion, loaders: ["datapack"] })], "datapack", instance()));
  assert.equal(bestCompatibleVersion([version()], "datapack", instance()), null);
  assert.equal(bestCompatibleVersion([version({ ...zipVersion, gameVersions: ["1.20.1"], loaders: ["datapack"] })], "datapack", instance()), null);
});

test("each content type requires a supported installable file", () => {
  assert.equal(bestCompatibleVersion([version({ files: [{ filename: "content.zip", primary: true }] })], "mod", instance()), null);
  assert.equal(bestCompatibleVersion([version({ files: [{ filename: "content.jar", primary: true }] })], "shader", instance()), null);
  assert.ok(bestCompatibleVersion([version({ files: [{ filename: "content.ZIP", primary: true }] })], "shader", instance()));
});

test("compatible versions prefer releases and then the newest publication", () => {
  const newestBeta = version({ id: "beta", versionType: "beta", publishedAt: "2026-03-01T00:00:00Z" });
  const olderRelease = version({ id: "release-old", publishedAt: "2026-01-01T00:00:00Z" });
  const newerRelease = version({ id: "release-new", publishedAt: "2026-02-01T00:00:00Z" });
  assert.equal(bestCompatibleVersion([newestBeta, olderRelease, newerRelease], "mod", instance())?.id, "release-new");
});

test("project details can preserve a selected version only for compatible instances", () => {
  const selected = version({ id: "selected", versionNumber: "2.0.0" });
  const latest = version({ id: "latest", versionNumber: "3.0.0", publishedAt: "2026-03-01T00:00:00Z" });

  assert.equal(compatibleVersionForInstance([latest, selected], "mod", instance(), selected.id)?.id, selected.id);
  assert.equal(compatibleVersionForInstance([selected], "mod", instance({ loader: "forge" }), selected.id), null);
  assert.equal(compatibleVersionForInstance([selected], "mod", instance({ minecraftVersion: "1.20.1" }), selected.id), null);
});
