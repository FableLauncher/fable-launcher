// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  getImportSelection,
  getLauncherImportAction,
  getLauncherImportDiagnostic,
} from "../src/features/instances/importFlow.ts";

test("routes each import source to the existing importer mode", () => {
  assert.deepEqual(getImportSelection("computer"), { mode: "modpack" });

  for (const launcher of ["official", "curseforge", "modrinth"]) {
    assert.deepEqual(getImportSelection(launcher), { mode: "launcher", launcher });
  }
});

test("keeps Official Launcher on review and imports CurseForge and Modrinth directly", () => {
  assert.equal(getLauncherImportAction("official"), "continue");
  assert.equal(getLauncherImportAction("curseforge"), "import");
  assert.equal(getLauncherImportAction("modrinth"), "import");
});

test("launcher diagnostics expose only stable codes and safe stages", () => {
  assert.deepEqual(
    getLauncherImportDiagnostic({
      code: "LAUNCHER_METADATA_INVALID",
      params: { stage: "profileMetadata", path: "C:\\Users\\private\\app.db" },
      technical_detail: "sensitive path",
    }),
    { code: "LAUNCHER_METADATA_INVALID", stage: "profileMetadata" },
  );
  assert.equal(getLauncherImportDiagnostic({ code: "INSTANCE_INSTALL_FAILED" }), null);
  assert.equal(getLauncherImportDiagnostic({ code: "LAUNCHER_METADATA_INVALID", params: [] }), null);
});
