// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ContentProject, ContentVersion } from "./types";
import type { Instance } from "../../types/instance";

export type InstallableContentType = Exclude<ContentProject["type"], "modpack" | "world">;

export function contentVersionHasInstallableFile(version: ContentVersion, type: InstallableContentType) {
  const file = version.files.find((candidate) => candidate.primary) ?? version.files[0];
  if (!file) return false;
  const filename = file.filename.toLowerCase();
  return type === "mod" ? filename.endsWith(".jar") : filename.endsWith(".zip");
}

export function versionCompatibleWithInstance(version: ContentVersion, type: InstallableContentType, instance: Instance) {
  if (!version.gameVersions.includes(instance.minecraftVersion)) return false;
  if (type === "mod") {
    const loader = instance.loader === "vanilla" ? "minecraft" : instance.loader;
    return version.loaders.some((candidate) => candidate.toLowerCase() === loader);
  }
  if (type === "datapack") {
    return version.loaders.some((candidate) => candidate.toLowerCase() === "datapack");
  }
  return true;
}

export function bestCompatibleVersion(versions: ContentVersion[], type: InstallableContentType, instance: Instance) {
  return versions
    .filter((version) => contentVersionHasInstallableFile(version, type)
      && versionCompatibleWithInstance(version, type, instance))
    .sort((left, right) => {
      const releaseDifference = Number(right.versionType === "release") - Number(left.versionType === "release");
      if (releaseDifference) return releaseDifference;
      return Date.parse(right.publishedAt) - Date.parse(left.publishedAt);
    })[0] ?? null;
}

export function compatibleVersionForInstance(
  versions: ContentVersion[],
  type: InstallableContentType,
  instance: Instance,
  preferredVersionId?: string | null,
) {
  if (!preferredVersionId) return bestCompatibleVersion(versions, type, instance);
  const preferred = versions.find((version) => version.id === preferredVersionId);
  return preferred
    && contentVersionHasInstallableFile(preferred, type)
    && versionCompatibleWithInstance(preferred, type, instance)
    ? preferred
    : null;
}
