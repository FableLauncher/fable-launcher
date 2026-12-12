// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type SkinModel = "classic" | "slim" | "auto-detect";
export type SkinTab = "my-skins" | "capes" | "browse";
export type SkinView = "grid" | "list";
export type SkinCollection = "saved" | "defaults";
export type CapePreviewMode = "cape" | "elytra";

export interface CapePreviewSettings {
  mode: CapePreviewMode;
  flying: boolean;
  autoRotate: boolean;
  rotationSpeed: number;
}

export interface CapeEntry {
  id: string;
  name: string;
  source: "official";
  textureDataUrl: string;
}

export interface CapeLibrary {
  capes: CapeEntry[];
  selectedCapeId: string;
  activeOfficialCapeId: string | null;
  warning: string | null;
}

export const DEFAULT_CAPE_PREVIEW_SETTINGS: CapePreviewSettings = {
  mode: "cape",
  flying: false,
  autoRotate: true,
  rotationSpeed: 0.5,
};

export const NO_CAPE_ID = "system:no-cape";

export const SKIN_TABS: ReadonlyArray<{ id: SkinTab; label: string }> = [
  { id: "my-skins", label: "skins.tabs.my-skins" },
  { id: "capes", label: "skins.tabs.capes" },
  { id: "browse", label: "skins.tabs.browse" },
];

export const SKIN_COLLECTIONS: ReadonlyArray<{ id: SkinCollection; label: string }> = [
  { id: "saved", label: "skins.savedSkins" },
  { id: "defaults", label: "skins.defaultSkins" },
];

export interface SkinEntry {
  id: string;
  name: string;
  model: SkinModel;
  importedAt: number;
  thumbnailDataUrl: string;
  origin?: "imported" | "minecraft-account" | "previous-account";
  attribution?: SkinAttribution | null;
}

export interface SkinAttribution {
  provider: "mosaicary";
  name: string | null;
  author?: string | null;
  publisher?: string | null;
  page: string;
  license: string | null;
}

export interface SkinLibrary {
  skins: SkinEntry[];
  selectedSkinId: string | null;
  selectedDefaultSkinId?: string | null;
  activeOfflineSkinId?: string | null;
  activeOfflineDefaultSkinId?: string | null;
  lastImportedSkinId?: string | null;
}

export function getSelectedSkinThumbnail(library: SkinLibrary): string | null {
  return library.skins.find((skin) => skin.id === library.selectedSkinId)?.thumbnailDataUrl ?? null;
}

export function getAppliedOfflineSkinAvatar(
  library: SkinLibrary,
  defaultSkins: readonly DefaultSkinEntry[],
): { source: string; isHeadThumbnail: boolean } | null {
  if (library.activeOfflineSkinId) {
    const activeSkin = library.skins.find((skin) => skin.id === library.activeOfflineSkinId);
    return activeSkin ? { source: activeSkin.thumbnailDataUrl, isHeadThumbnail: true } : null;
  }
  const activeDefaultSkin = defaultSkins.find((skin) => skin.id === library.activeOfflineDefaultSkinId);
  return activeDefaultSkin
    ? { source: activeDefaultSkin.textureUrl, isHeadThumbnail: false }
    : null;
}

export interface DefaultSkinEntry {
  id: string;
  name: string;
  model: SkinModel;
  textureUrl: string;
}

export interface SkinFilePreview {
  importToken: string;
  suggestedName: string;
  textureDataUrl: string;
  thumbnailDataUrl: string;
}

export interface MinecraftSkinPreview extends SkinFilePreview {
  model: SkinModel;
  savedSkinId?: string | null;
  defaultSkinId?: string | null;
}

export interface MinecraftSkinLookup extends MinecraftSkinPreview {
  username: string;
  modelKnown: boolean;
}

export function validateMinecraftUsername(username: string): string | null {
  const trimmed = username.trim();
  return /^[A-Za-z0-9_]{3,16}$/.test(trimmed)
    ? null
    : "Enter a Minecraft Java username with 3-16 letters, numbers, or underscores.";
}

export function filterSkinEntries(skins: SkinEntry[], query: string): SkinEntry[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return skins;
  return skins.filter((skin) => skin.name.toLocaleLowerCase().includes(normalizedQuery));
}

export function filterDefaultSkins(skins: DefaultSkinEntry[], query: string): DefaultSkinEntry[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return skins;
  return skins.filter((skin) => skin.name.toLocaleLowerCase().includes(normalizedQuery));
}

export function getSkinNameFromPath(path: string): string {
  const fileName = path.split(/[\\/]/).pop() ?? "";
  const name = fileName.replace(/\.png$/i, "").trim();
  return name.slice(0, 40) || "Imported skin";
}

export function getSkinModelLabel(model: SkinModel): string {
  if (model === "slim") return "Slim";
  if (model === "classic") return "Classic";
  return "Auto-detect";
}
