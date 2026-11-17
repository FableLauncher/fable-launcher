// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type MosaicarySort = "popular" | "today" | "week" | "newest";

export interface MosaicaryCredit {
  name: string;
  url: string;
}

export interface MosaicarySkin {
  id: string;
  name: string;
  arms: "classic" | "slim";
  width: number;
  height: number;
  png: string;
  preview: string;
  front: string;
  render: string;
  page: string;
  author: MosaicaryCredit | null;
  publisher: MosaicaryCredit | null;
  license: string | null;
  tags: string[];
  likes: number | null;
  downloads: number | null;
  published: string | null;
  found: boolean;
}

export interface MosaicarySkinPage {
  skins: MosaicarySkin[];
  page: number;
  per: number;
  total: number;
  pages: number;
}

export interface MosaicarySkinTag {
  tag: string;
  count: number;
}

export interface MosaicarySkinFilters {
  query: string;
  sort: MosaicarySort;
  tags: string[];
  page: number;
  per: number;
}

export const MOSAICARY_BASE_URL = "https://mosaicary.com";
const SKIN_ID_PATTERN = /^[0-9A-Za-z]{12}$/;

function safeMosaicaryUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value, MOSAICARY_BASE_URL);
    return url.protocol === "https:" && url.hostname === "mosaicary.com" ? url.href : null;
  } catch {
    return null;
  }
}

function parseCredit(value: unknown, skinPage: string): MosaicaryCredit | null {
  if (!value || typeof value !== "object") return null;
  const credit = value as Record<string, unknown>;
  const name = typeof credit.name === "string" ? credit.name.trim() : "";
  return name ? { name, url: skinPage } : null;
}

function finiteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseSkin(value: unknown): MosaicarySkin | null {
  if (!value || typeof value !== "object") return null;
  const skin = value as Record<string, unknown>;
  const page = safeMosaicaryUrl(skin.page);
  const png = safeMosaicaryUrl(skin.png);
  const preview = safeMosaicaryUrl(skin.preview);
  const front = safeMosaicaryUrl(skin.front);
  const render = safeMosaicaryUrl(skin.render);
  if (
    typeof skin.id !== "string" || !SKIN_ID_PATTERN.test(skin.id)
    || typeof skin.name !== "string" || !skin.name.trim()
    || (skin.arms !== "classic" && skin.arms !== "slim")
    || !page || !png || !preview || !front || !render
    || typeof skin.width !== "number" || typeof skin.height !== "number"
  ) return null;

  const published = typeof skin.published === "string" && Number.isFinite(Date.parse(skin.published))
    ? skin.published
    : null;
  return {
    id: skin.id,
    name: skin.name.trim(),
    arms: skin.arms,
    width: skin.width,
    height: skin.height,
    png,
    preview,
    front,
    render,
    page,
    author: parseCredit(skin.author, page),
    publisher: parseCredit(skin.publisher, page),
    license: typeof skin.license === "string" && skin.license.trim() ? skin.license.trim() : null,
    tags: Array.isArray(skin.tags)
      ? skin.tags.filter((tag): tag is string => typeof tag === "string" && Boolean(tag.trim()))
      : [],
    likes: finiteCount(skin.likes),
    downloads: finiteCount(skin.downloads),
    published,
    found: skin.found === true,
  };
}

export function buildMosaicarySkinsUrl(filters: MosaicarySkinFilters): string {
  const params = new URLSearchParams({
    size: "64",
    sort: filters.sort === "popular" ? "popular" : "new",
    page: String(Math.max(1, Math.floor(filters.page))),
    per: String(Math.min(100, Math.max(1, Math.floor(filters.per)))),
  });
  const query = filters.query.trim();
  if (query) params.set("q", query);
  const tags = filters.tags.filter(Boolean).slice(0, 10);
  if (tags.length) params.set("tag", tags.join(","));
  return `${MOSAICARY_BASE_URL}/api/skins?${params.toString()}`;
}

export function parseMosaicarySkinPage(value: unknown): MosaicarySkinPage {
  if (!value || typeof value !== "object") throw new Error("Mosaicary returned an invalid skin catalogue response.");
  const page = value as Record<string, unknown>;
  if (!Array.isArray(page.skins)) throw new Error("Mosaicary returned an invalid skin catalogue response.");
  return {
    skins: page.skins.map(parseSkin).filter((skin): skin is MosaicarySkin => skin !== null),
    page: finiteCount(page.page) ?? 1,
    per: finiteCount(page.per) ?? 48,
    total: finiteCount(page.total) ?? 0,
    pages: finiteCount(page.pages) ?? 0,
  };
}

export function parseMosaicarySkinTags(value: unknown): MosaicarySkinTag[] {
  if (!value || typeof value !== "object" || !Array.isArray((value as Record<string, unknown>).tags)) {
    throw new Error("Mosaicary returned an invalid tag list.");
  }
  return ((value as { tags: unknown[] }).tags)
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const tag = entry as Record<string, unknown>;
      const name = typeof tag.tag === "string" ? tag.tag.trim() : "";
      const count = finiteCount(tag.count);
      return name && count !== null ? [{ tag: name, count }] : [];
    });
}

export function filterMosaicaryByPublishedDate(
  skins: MosaicarySkin[],
  sort: MosaicarySort,
  now = Date.now(),
): MosaicarySkin[] {
  if (sort === "popular" || sort === "newest") return skins;
  const date = new Date(now);
  let cutoff = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (sort === "week") {
    const daysSinceMonday = (date.getDay() + 6) % 7;
    cutoff -= daysSinceMonday * 24 * 60 * 60 * 1000;
  }
  return skins.filter((skin) => {
    if (!skin.published) return false;
    const published = Date.parse(skin.published);
    return published >= cutoff && published <= now;
  });
}