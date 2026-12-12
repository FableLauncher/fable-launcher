// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("Rust boundary audit reports commands and emitted events missing from the reviewed inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-rust-audit-"));
  const rustDirectory = join(root, "src-tauri", "src");

  try {
    await mkdir(rustDirectory, { recursive: true });
    await writeFile(join(rustDirectory, "commands.rs"), `
      #[tauri::command]
      pub fn list_instances() -> Result<Vec<String>, String> {
        Ok(Vec::new())
      }

      #[tauri::command]
      pub fn delete_instance() -> Result<(), String> {
        Err("Could not delete instance.".to_string())
      }

      fn emit_status(app: &AppHandle) {
        let _ = app.emit("launcher-status", "ready");
      }
    `);
    await writeFile(join(root, "inventory.csv"), [
      "source_file,component_or_function,type,classification,reason",
      "src-tauri/src/**/*.rs,list_instances,rust_command,application_ui,",
      "",
    ].join("\n"));

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-rust-boundaries.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(
      report.candidates.map(({ kind, name }) => [kind, name]),
      [
        ["command", "list_instances"],
        ["command", "delete_instance"],
        ["event", "launcher-status"],
      ],
    );
    assert.deepEqual(
      report.issues.map(({ code, name }) => [code, name]),
      [
        ["unclassified_rust_boundary", "delete_instance"],
        ["unclassified_rust_boundary", "launcher-status"],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Rust boundary feature batches do not absorb unrelated commands from the same file", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-rust-batch-"));
  const rustDirectory = join(root, "src-tauri", "src");

  try {
    await mkdir(rustDirectory, { recursive: true });
    await writeFile(join(rustDirectory, "commands.rs"), `
      #[tauri::command]
      pub fn get_java_runtimes() -> Result<Vec<String>, String> {
        Ok(Vec::new())
      }

      #[tauri::command]
      pub fn delete_instance() -> Result<(), String> {
        Err("Could not delete instance.".to_string())
      }
    `);
    await writeFile(join(root, "inventory.csv"), [
      "source_file,component_or_function,type,classification,reason,feature_batch",
      "src-tauri/src/commands.rs,get_java_runtimes,rust_command,application_ui,,java-manager",
      "",
    ].join("\n"));

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-rust-boundaries.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--batch", "java-manager",
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(report.candidates.map(({ name }) => name), ["get_java_runtimes"]);
    assert.deepEqual(report.issues, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
