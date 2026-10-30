import type { ContentGalleryImage, ContentProject, ContentProvider } from "./types";

export interface FeaturedModpack {
  project: ContentProject;
  artworkUrls: string[];
}

export interface FeaturedModpacksCache {
  expiresAt: number;
  projects: FeaturedModpack[];
}

const FEATURED_CACHE_TTL_MS = 30 * 60 * 1000;
const FEATURED_CACHE_KEY = "fable-featured-modpacks-v1";
let featuredModpacksCache: FeaturedModpacksCache | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSecureImageUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isCachedProject(value: unknown): value is ContentProject {
  if (!isRecord(value)) return false;
  const stringFields = ["id", "slug", "title", "description", "author", "pageUrl", "publishedAt", "updatedAt"];
  if (stringFields.some((field) => typeof value[field] !== "string")) return false;
  if (!value.id || value.provider !== "modrinth" || value.type !== "modpack") return false;
  if (value.iconUrl !== null && !isSecureImageUrl(typeof value.iconUrl === "string" ? value.iconUrl : null)) return false;
  if (value.downloads !== null && (typeof value.downloads !== "number" || !Number.isFinite(value.downloads))) return false;
  if (value.followers !== null && (typeof value.followers !== "number" || !Number.isFinite(value.followers))) return false;
  if (value.body !== null && typeof value.body !== "string") return false;
  if (value.clientSide !== null && typeof value.clientSide !== "string") return false;
  if (value.serverSide !== null && typeof value.serverSide !== "string") return false;
  if (!["categories", "gameVersions", "loaders"].every((field) =>
    Array.isArray(value[field]) && value[field].every((entry) => typeof entry === "string"))) return false;
  if (value.gallery !== undefined && (!Array.isArray(value.gallery) || !value.gallery.every((image) =>
    isRecord(image) && isSecureImageUrl(typeof image.url === "string" ? image.url : null)
    && (image.title === null || typeof image.title === "string")
    && (image.description === null || typeof image.description === "string")
    && typeof image.featured === "boolean"))) return false;
  return true;
}

function isCachedFeaturedModpack(value: unknown): value is FeaturedModpack {
  return isRecord(value)
    && isCachedProject(value.project)
    && Array.isArray(value.artworkUrls)
    && value.artworkUrls.length > 0
    && value.artworkUrls.every((url) => typeof url === "string" && isSecureImageUrl(url));
}

function readPersistedFeaturedCache(): FeaturedModpacksCache | null {
  if (typeof window === "undefined") return null;
  let serialized: string | null;
  try {
    serialized = window.sessionStorage.getItem(FEATURED_CACHE_KEY);
  } catch (error) {
    console.warn("Unable to read cached featured Modrinth modpacks", error);
    return null;
  }
  if (!serialized) return null;

  try {
    const value: unknown = JSON.parse(serialized);
    if (!isRecord(value) || typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)
      || !Array.isArray(value.projects) || value.projects.length > 5
      || !value.projects.every(isCachedFeaturedModpack)) {
      throw new Error("Cached featured Modrinth modpacks have an invalid format.");
    }
    return { expiresAt: value.expiresAt, projects: value.projects };
  } catch (error) {
    console.warn("Discarding invalid cached featured Modrinth modpacks", error);
    try {
      window.sessionStorage.removeItem(FEATURED_CACHE_KEY);
    } catch (storageError) {
      console.warn("Unable to remove invalid cached featured Modrinth modpacks", storageError);
    }
    return null;
  }
}

function persistFeaturedCache(cache: FeaturedModpacksCache): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(FEATURED_CACHE_KEY, JSON.stringify(cache));
  } catch (error) {
    console.warn("Unable to cache featured Modrinth modpacks", error);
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
  if (!featuredModpacksCache) featuredModpacksCache = readPersistedFeaturedCache();
  return featuredModpacksCache;
}

export function cacheFeaturedModpacks(projects: FeaturedModpack[], now = Date.now()): void {
  featuredModpacksCache = { expiresAt: now + FEATURED_CACHE_TTL_MS, projects };
  persistFeaturedCache(featuredModpacksCache);
}

export function invalidateFeaturedModpacksCache(): void {
  const cache = getCachedFeaturedModpacks();
  if (!cache) return;
  featuredModpacksCache = { ...cache, expiresAt: 0 };
  persistFeaturedCache(featuredModpacksCache);
}

export function getNextFeaturedIndex(currentIndex: number, direction: -1 | 1, count: number): number {
  if (count < 1) return 0;
  return (currentIndex + direction + count) % count;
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

export function isFeaturedModpacksCacheFresh(cache: FeaturedModpacksCache | null, now = Date.now()): boolean {
  return cache !== null && cache.expiresAt > now;
}
