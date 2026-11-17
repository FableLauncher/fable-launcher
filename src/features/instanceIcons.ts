// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

const builtInIconFiles = import.meta.glob<string>("../assets/instance-icons/*.png", {
  eager: true,
  query: "?url",
  import: "default",
});

export const BUILTIN_INSTANCE_ICON_PREFIX = "builtin:";

export const builtinInstanceIcons = Object.entries(builtInIconFiles)
  .map(([path, url]) => ({
    fileName: path.slice(path.lastIndexOf("/") + 1),
    url,
  }))
  .sort((left, right) => left.fileName.localeCompare(right.fileName, undefined, { numeric: true }));

export function getBuiltinInstanceIconUrl(icon: string | null | undefined): string | null {
  if (!icon?.startsWith(BUILTIN_INSTANCE_ICON_PREFIX)) return null;
  const fileName = icon.slice(BUILTIN_INSTANCE_ICON_PREFIX.length);
  return builtinInstanceIcons.find((asset) => asset.fileName === fileName)?.url ?? null;
}

export function getInstanceIconUrl(icon: string | null | undefined): string | null {
  if (!icon) return null;
  if (icon.startsWith(BUILTIN_INSTANCE_ICON_PREFIX)) return getBuiltinInstanceIconUrl(icon);
  return /^(https?:|data:image\/)/i.test(icon) ? icon : null;
}

export function getInstanceIconLabel(fileName: string): string {
  return fileName
    .replace(/^\d+-/, "")
    .replace(/\.png$/i, "")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}