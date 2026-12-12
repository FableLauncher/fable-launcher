// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type LauncherImportSource = "official" | "curseforge" | "modrinth";
export type ImportSource = "computer" | LauncherImportSource;

export interface LauncherImportDiagnostic {
  code: string;
  stage: string | null;
}

const launcherDiscoveryStages = [
  "profileDirectory",
  "profileEnumeration",
  "profileMetadata",
  "databaseSchema",
  "discoveryOperation",
  "launcherSelection",
  "detectionTask",
  "discoveryTask",
];

export function getLauncherImportDiagnostic(value: unknown): LauncherImportDiagnostic | null {
  if (!value || typeof value !== "object" || !("code" in value) || typeof value.code !== "string") {
    return null;
  }
  if (!value.code.startsWith("LAUNCHER_")) return null;
  const params = "params" in value ? value.params : undefined;
  if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params))) {
    return null;
  }
  const stageParam = params && typeof params === "object" && "stage" in params
    ? params.stage
    : null;
  const stage = typeof stageParam === "string" && launcherDiscoveryStages.includes(stageParam)
    ? stageParam
    : null;
  return { code: value.code, stage };
}

export interface LauncherProfile {
  profileId: string;
  sourceDirectory: string;
  name: string;
  minecraftVersion: string | null;
  loader: string | null;
  loaderVersion: string | null;
  icon: string | null;
  sourcePath: string | null;
  supported: boolean;
  reason: string | null;
  sharedDirectory: boolean;
  sharedDirectoryHint: string | null;
  fileCount: number;
  totalBytes: number;
}

export function getLauncherImportAction(source: LauncherImportSource): "import" | "continue" {
  return source === "official" ? "continue" : "import";
}

export type ImportSelection =
  | { mode: "modpack" }
  | { mode: "launcher"; launcher: LauncherImportSource };

export function getImportSelection(source: ImportSource): ImportSelection {
  if (source === "computer") return { mode: "modpack" };
  return { mode: "launcher", launcher: source };
}
