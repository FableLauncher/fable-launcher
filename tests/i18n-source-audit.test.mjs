// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("source audit detects visible literals, respects translation calls, and requires reviewed exclusions", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "Example.tsx"), `
      export function Example({ ready }) {
        const message = "Ready";
        const count = 2;
        return <section className="panel" data-state="idle">
          <button aria-label="Close dialog" title="Close">Save</button>
          {ready ? <span>Delete</span> : <span>{t("common:loading")}</span>}
          <span>{message}</span>
          <span>{\`\${count} items\`}</span>
          <span>Modrinth</span>
        </section>;
      }
    `);
    await writeFile(join(root, "inventory.csv"), [
      "key,english_text,source_file,classification,reason",
      "common.provider.modrinth,Modrinth,src/Example.tsx,excluded,Third-party provider name.",
      "common.save,Save,src/Example.tsx,application_ui,",
      "",
    ].join("\n"));

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(
      report.candidates.map(({ text, kind }) => [text, kind]).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
      [
        ["Close", "jsx-attribute"],
        ["Close dialog", "jsx-attribute"],
        ["Delete", "jsx-text"],
        ["Modrinth", "jsx-text"],
        ["Ready", "jsx-expression"],
        ["Save", "jsx-text"],
        ["{{count}} items", "jsx-expression"],
      ],
    );
    assert.ok(report.issues.some((issue) => issue.code === "untranslated_source" && issue.text === "Save"));
    assert.ok(report.issues.some((issue) => issue.code === "unclassified_source" && issue.text === "Delete"));
    assert.ok(!report.issues.some((issue) => issue.text === "Modrinth"));
    assert.ok(!report.candidates.some(({ text }) => text === "common:loading"));
    assert.ok(!report.candidates.some(({ text }) => ["panel", "idle"].includes(text)));
    assert.equal(report.candidates.find(({ text }) => text === "Close dialog").context, "attribute:aria-label");
    assert.equal(report.candidates.find(({ text }) => text === "Save").context, "button");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit detects translation keys addressed through the wrong namespace", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-reference-audit-"));
  const sourceDirectory = join(root, "src");
  const englishDirectory = join(sourceDirectory, "i18n", "locales", "en");

  try {
    await mkdir(englishDirectory, { recursive: true });
    await writeFile(join(sourceDirectory, "Example.tsx"), `
      import { useTranslation } from "react-i18next";
      export function Example() {
        const { t } = useTranslation("instances");
        return <button>{t("actions.cancel")}</button>;
      }
      export function CommonExample() {
        const { t } = useTranslation("common");
        return <button>{t("actions.cancel")}</button>;
      }
    `);
    await writeFile(join(englishDirectory, "common.json"), JSON.stringify({ actions: { cancel: "Cancel" } }));
    await writeFile(join(englishDirectory, "instances.json"), JSON.stringify({ detail: { title: "Instance" } }));
    await writeFile(join(root, "inventory.csv"), "key,english_text,source_file,classification,reason\n");

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(report.issues.map(({ code, file, namespace, key }) => ({ code, file, namespace, key })), [
      {
        code: "unresolved_translation_reference",
        file: "src/Example.tsx",
        namespace: "instances",
        key: "actions.cancel",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit detects hardcoded fallbacks in logical-or and nullish JSX expressions", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-logical-fallback-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "Example.tsx"), `
      export function Example({ description, title }) {
        return <>
          <p>{description || "No short description is available."}</p>
          <p>{title ?? "Title unavailable"}</p>
        </>;
      }
    `);
    await writeFile(join(root, "inventory.csv"), "key,english_text,source_file,classification,reason\n");

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(
      report.candidates.map(({ text, kind }) => [text, kind]),
      [
        ["No short description is available.", "jsx-expression"],
        ["Title unavailable", "jsx-expression"],
      ],
    );
    assert.deepEqual(report.issues.map(({ code }) => code), ["unclassified_source", "unclassified_source"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit finds dynamic error setters beyond the generic setError name", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-error-setter-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "Example.tsx"), `
      export function Example({ setGroupError }) {
        setGroupError("Unable to save this group.");
        setGroupError("library.errors.saveFailed");
        return null;
      }
    `);
    await writeFile(join(root, "inventory.csv"), "key,english_text,source_file,classification,reason\n");

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.ok(report.candidates.some(({ kind, text }) =>
      kind === "ui-message" && text === "Unable to save this group.",
    ));
    assert.ok(!report.candidates.some(({ text }) => text === "library.errors.saveFailed"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit detects user-facing text stored in badge properties", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-badge-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "Example.tsx"), `
      const option = { badge: "Available" };
      export function Example() {
        return <span>{option.badge}</span>;
      }
    `);
    await writeFile(join(root, "inventory.csv"), "key,english_text,source_file,classification,reason\n");

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(report.candidates.map(({ text, kind }) => [text, kind]), [["Available", "text-property"]]);
    assert.equal(report.issues[0]?.code, "unclassified_source");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit includes HTML body text and accessible attributes outside src", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-html-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "App.tsx"), "export function App() { return null; }\n");
    await writeFile(join(root, "index.html"), '<main><button aria-label="Close dialog">Save</button></main>\n');
    await writeFile(join(root, "inventory.csv"), "key,english_text,source_file,classification,reason\n");

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(
      report.candidates
        .filter(({ file }) => file === "index.html")
        .map(({ text, kind }) => [text, kind])
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
      [
        ["Close dialog", "html-attribute"],
        ["Save", "html-text"],
      ],
    );
    assert.ok(report.issues.some((issue) => issue.code === "unclassified_source" && issue.text === "Save"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit scopes candidates to the assigned feature batch", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-batch-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "App.tsx"), "export function App() { return <><button>Save</button><button>Delete</button><button>Remove</button></>; }\n");
    await writeFile(join(root, "inventory.csv"), [
      "key,english_text,source_file,classification,reason,feature_batch",
      "settings.save,Save,src/App.tsx,application_ui,,shared-shell",
      "instances.delete,Delete,src/App.tsx,application_ui,,instance-java",
      "",
    ].join("\n"));

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--batch", "shared-shell",
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.equal(report.batch, "shared-shell");
    assert.deepEqual(report.candidates.map(({ text }) => text), ["Save", "Remove"]);
    assert.deepEqual(report.issues.map(({ text }) => text), ["Save", "Remove"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit scopes candidates through inventory file globs", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-glob-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "App.tsx"), "export function App() { return <button>Save</button>; }\n");
    await writeFile(join(root, "inventory.csv"), [
      "key,english_text,source_file,classification,reason,feature_batch",
      "shell.copy,Shell copy,src/**/*.tsx,dynamic_collection,Reviewed shell source scope.,shared-shell",
      "",
    ].join("\n"));

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--batch", "shared-shell",
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(report.candidates.map(({ file, text }) => [file, text]), [["src/App.tsx", "Save"]]);
    assert.deepEqual(report.issues.map(({ code, text }) => [code, text]), [
      ["unclassified_source", "Save"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source audit detects literal CSS-generated interface text", async () => {
  const root = await mkdtemp(join(tmpdir(), "fable-i18n-css-audit-"));
  const sourceDirectory = join(root, "src");

  try {
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "App.tsx"), "export function App() { return null; }\n");
    await writeFile(join(sourceDirectory, "status.css"), "/* generated\ntext below */\n.status::after { content: \"Ready\"; }\n.empty::after { content: 'No results'; }\n");
    await writeFile(join(root, "inventory.csv"), "key,english_text,source_file,classification,reason\n");

    const result = spawnSync(process.execPath, [
      "scripts/audit-i18n-source.mjs",
      "--root", root,
      "--inventory", join(root, "inventory.csv"),
      "--json",
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.notEqual(result.stdout.trim(), "", result.stderr);
    const report = JSON.parse(result.stdout);

    assert.equal(result.status, 1, result.stderr);
    assert.ok(report.candidates.some(({ file, kind, text }) =>
      file === "src/status.css" && kind === "css-content" && text === "Ready",
    ));
    assert.ok(report.candidates.some(({ file, kind, text }) =>
      file === "src/status.css" && kind === "css-content" && text === "No results",
    ));
    assert.deepEqual(report.candidates.filter(({ file }) => file === "src/status.css").map(({ line }) => line), [3, 4]);
    assert.ok(report.issues.some((issue) => issue.code === "unclassified_source" && issue.text === "Ready"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared-shell translation inventory does not retain assembled English accessibility text", () => {
  const result = spawnSync(process.execPath, [
    "scripts/audit-i18n-source.mjs",
    "--batch", "shared-shell",
    "--json",
  ], { cwd: process.cwd(), encoding: "utf8" });

  assert.notEqual(result.stdout.trim(), "", result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(!report.issues.some(({ text }) => text === "{{label}}, {{activeItems}}"));
});
