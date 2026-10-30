import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  filterDefaultSkins,
  filterSkinEntries,
  getSkinNameFromPath,
  getSkinModelLabel,
  getSelectedSkinThumbnail,
  DEFAULT_CAPE_PREVIEW_SETTINGS,
  NO_CAPE_ID,
  SKIN_TABS,
  validateMinecraftUsername,
} from "../src/features/skins/model.ts";

const skins = [
  { id: "one", name: "Midnight", model: "classic", importedAt: 1, thumbnailDataUrl: "" },
  { id: "two", name: "Sky Blue", model: "slim", importedAt: 2, thumbnailDataUrl: "" },
];

test("skins section exposes only My Skins, Capes, and Browse in order", () => {
  assert.deepEqual(SKIN_TABS.map(({ label }) => label), ["My Skins", "Capes", "Browse"]);
  assert.equal(SKIN_TABS.some(({ label }) => label === "History"), false);
});

test("skin collections expose exactly Saved Skins and Default Skins", async () => {
  const { SKIN_COLLECTIONS } = await import("../src/features/skins/model.ts");
  assert.deepEqual(SKIN_COLLECTIONS, [
    { id: "saved", label: "Saved Skins" },
    { id: "defaults", label: "Default Skins" },
  ]);
});

test("skin import is available from the toolbar without a duplicate grid card", () => {
  const skinsPage = readFileSync(new URL("../src/pages/Skins.tsx", import.meta.url), "utf8");
  assert.match(skinsPage, /onClick=\{\(\) => void beginImport\(\)\} disabled=\{importing \|\| libraryLoading\}/);
  assert.doesNotMatch(skinsPage, /skin-import-tile|Import Skin/);
});

test("cape preview defaults rotate in cape mode with the system no-cape selection", () => {
  assert.deepEqual(DEFAULT_CAPE_PREVIEW_SETTINGS, {
    mode: "cape",
    flying: false,
    autoRotate: true,
    rotationSpeed: 0.5,
  });
  assert.equal(NO_CAPE_ID, "system:no-cape");
});

test("skin search is case-insensitive, trims input, and preserves the empty query", () => {
  assert.deepEqual(filterSkinEntries(skins, "  SKY "), [skins[1]]);
  assert.deepEqual(filterSkinEntries(skins, ""), skins);
  assert.deepEqual(filterSkinEntries(skins, "missing"), []);
});

test("default skin search filters bundled entries case-insensitively", () => {
  const defaults = [
    { id: "default-steve", name: "Steve", model: "auto-detect", textureUrl: "/steve.png" },
    { id: "default-alex", name: "Alex", model: "auto-detect", textureUrl: "/alex.png" },
  ];
  assert.deepEqual(filterDefaultSkins(defaults, "  alex "), [defaults[1]]);
  assert.deepEqual(filterDefaultSkins(defaults, ""), defaults);
  assert.deepEqual(filterDefaultSkins(defaults, "missing"), []);
});

test("skin names are derived safely from Windows and POSIX paths", () => {
  assert.equal(getSkinNameFromPath("C:\\skins\\Night.png"), "Night");
  assert.equal(getSkinNameFromPath("/skins/Blue.PNG"), "Blue");
  assert.equal(getSkinNameFromPath(""), "Imported skin");
});

test("skin model labels preserve explicit and auto-detected arm models", () => {
  assert.equal(getSkinModelLabel("classic"), "Classic");
  assert.equal(getSkinModelLabel("slim"), "Slim");
  assert.equal(getSkinModelLabel("auto-detect"), "Auto-detect");
});

test("Minecraft Java username validation trims and accepts only supported names", () => {
  assert.equal(validateMinecraftUsername("  Notch "), null);
  assert.equal(validateMinecraftUsername("Player_123"), null);
  assert.match(validateMinecraftUsername("ab"), /3-16/);
  assert.match(validateMinecraftUsername("bad-name"), /3-16/);
  assert.match(validateMinecraftUsername("a name"), /3-16/);
  assert.match(validateMinecraftUsername("a".repeat(17)), /3-16/);
});

test("selected skin avatar uses the active profile's selected skin thumbnail", () => {
  const library = { skins, selectedSkinId: "two" };
  assert.equal(getSelectedSkinThumbnail(library), skins[1].thumbnailDataUrl);
  assert.equal(getSelectedSkinThumbnail({ skins, selectedSkinId: null }), null);
  assert.equal(getSelectedSkinThumbnail({ skins, selectedSkinId: "missing" }), null);
});
