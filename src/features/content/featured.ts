// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ContentGalleryImage, ContentProject, ContentProvider } from "./types";

export interface FeaturedModpack {
  project: ContentProject;
  artworkUrls: string[];
}

export interface FeaturedModpacksCache {
  projects: FeaturedModpack[];
}

let featuredModpacksCache: FeaturedModpacksCache | null = null;

function isSecureImageUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function getFeaturedArtworkUrls(project: ContentProject): string[] {
  const gallery = project.gallery ?? [];
  const orderedGallery: ContentGalleryImage[] = [
    ...gallery.filter((image) => image.featured),
    ...gallery.filter((image) => !image.featured),
  ];
  const urls = orderedGallery.map((image) => image.url);
  if (project.iconUrl) urls.push(project.iconUrl);
  return [...new Set(urls.filter(isSecureImageUrl))];
}

export function getCachedFeaturedModpacks(): FeaturedModpacksCache | null {
  return featuredModpacksCache;
}

export function cacheFeaturedModpacks(projects: FeaturedModpack[]): void {
  featuredModpacksCache = { projects };
}

export function invalidateFeaturedModpacksCache(): void {
  featuredModpacksCache = null;
}

export function getNextFeaturedIndex(currentIndex: number, direction: -1 | 1, count: number): number {
  if (count < 1) return 0;
  return (currentIndex + direction + count) % count;
}

export function randomizeFeaturedCandidates(
  candidates: ContentProject[],
  random: () => number = Math.random,
): ContentProject[] {
  const shuffled = [...new Map(candidates
    .filter((project) => project.type === "modpack")
    .map((project) => [project.id, project])).values()];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.min(index, Math.max(0, Math.floor(random() * (index + 1))));
    [shuffled[index], shuffled[randomIndex]] = [shuffled[randomIndex], shuffled[index]];
  }
  return shuffled;
}

export async function resolveFeaturedModpacks(
  provider: ContentProvider,
  candidates: ContentProject[],
  signal?: AbortSignal,
  limit = 5,
): Promise<FeaturedModpack[]> {
  const distinctCandidates = [...new Map(candidates.map((project) => [project.id, project])).values()];
  const featured: FeaturedModpack[] = [];
  let resolutionError: unknown;

  for (const candidate of distinctCandidates) {
    if (featured.length >= limit) break;
    if (signal?.aborted) throw new DOMException("Request aborted", "AbortError");
    if (!candidate.id.trim() || candidate.type !== "modpack") continue;

    let project: ContentProject;
    try {
      project = await provider.getProject(candidate.id, signal);
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      const message = error instanceof Error ? error.message : "";
      if (/request failed \(404\)|without an ID|without a title|without a slug|unsupported .*content type/i.test(message)) {
        console.warn(`Skipping unavailable featured Modrinth project ${candidate.id}`, error);
        continue;
      }
      resolutionError = error;
      break;
    }

    if (project.id !== candidate.id || project.provider !== "modrinth" || project.type !== "modpack"
      || !project.title.trim() || !project.description.trim()) continue;
    const artworkUrls = getFeaturedArtworkUrls(project);
    if (artworkUrls.length === 0) continue;
    featured.push({ project, artworkUrls });
  }

  if (featured.length === 0 && resolutionError) {
    const reason = resolutionError instanceof Error ? ` ${resolutionError.message}` : "";
    throw new Error(`Unable to resolve Modrinth featured modpacks.${reason}`);
  }
  return featured;
}

