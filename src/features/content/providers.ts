// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type {
  ContentCategory,
  ContentDependency,
  ContentFile,
  ContentGalleryImage,
  ContentProject,
  ContentProjectSearchPage,
  ContentProjectType,
  ContentProvider,
  ContentProviderId,
  ContentSearchFilters,
  ContentVersion,
} from "./types";

const MODRINTH_API = "https://api.modrinth.com/v2";
const MODRINTH_REQUEST_TIMEOUT_MS = 15_000;
const MODRINTH_SEARCH_CACHE_MS = 30_000;
const MODRINTH_MAX_BACKOFF_MS = 60_000;
const modrinthSearchCache = new Map<string, { expiresAt: number; value: { hits: ModrinthProjectResponse[]; total_hits?: number } }>();
const modrinthSearchRequests = new Map<string, Promise<{ hits: ModrinthProjectResponse[]; total_hits?: number }>>();
let modrinthRateLimitUntil = 0;
let modrinthRateLimitCount = 0;
const modrinthProjectTypes: Record<string, ContentProjectType> = {
  modpack: "modpack",
  mod: "mod",
  resourcepack: "resourcepack",
  shader: "shader",
  datapack: "datapack",
};

interface ModrinthProjectResponse {
  project_id?: string;
  id?: string;
  slug: string;
  project_type: string;
  all_project_types?: string[];
  title: string;
  description: string;
  author?: string;
  team?: string;
  downloads: number;
  followers?: number;
  follows?: number;
  icon_url?: string | null;
  categories?: string[];
  game_versions?: string[];
  versions?: string[];
  loaders?: string[];
  body?: string | null;
  client_side?: string | null;
  server_side?: string | null;
  gallery?: Array<string | { url: string; title?: string | null; description?: string | null; featured?: boolean }>;
  featured_gallery?: string | null;
  date_created: string;
  date_modified: string;
}

interface ModrinthVersionResponse {
  id: string;
  project_id?: string | null;
  name: string;
  version_number: string;
  game_versions: string[];
  loaders: string[];
  files: Array<{ filename: string; url: string; primary: boolean; size: number; hashes?: { sha1?: string } }>;
  version_type?: string;
  changelog?: string | null;
  dependencies?: Array<{ project_id?: string | null; version_id?: string | null; dependency_type: string }>;
  date_published: string;
}

interface ModrinthTeamMemberResponse {
  role: string;
  user: { username: string; name?: string | null };
}

interface ModrinthCategoryResponse {
  project_type: string;
  category?: string;
  name?: string;
  header: string;
}

export class ModrinthRateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Modrinth is rate limiting requests. Please retry shortly.");
    this.name = "ModrinthRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMilliseconds(value: string | null, now: number) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

function applyRateLimit(retryAfter: string | null) {
  const now = Date.now();
  modrinthRateLimitCount += 1;
  const exponentialDelay = Math.min(1000 * 2 ** Math.min(modrinthRateLimitCount - 1, 6), MODRINTH_MAX_BACKOFF_MS);
  const delay = Math.max(exponentialDelay, retryAfterMilliseconds(retryAfter, now));
  modrinthRateLimitUntil = Math.max(modrinthRateLimitUntil, now + delay);
  return Math.max(0, modrinthRateLimitUntil - now);
}

function throwIfRateLimited() {
  const remaining = modrinthRateLimitUntil - Date.now();
  if (remaining > 0) throw new ModrinthRateLimitError(remaining);
}

function waitForSharedRequest<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) return Promise.reject(new DOMException("Request aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Request aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

async function requestJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  throwIfRateLimited();
  const timeoutController = new AbortController();
  const timeout = setTimeout(() => timeoutController.abort(), MODRINTH_REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
  try {
    const response = await fetch(url, { signal: requestSignal });
    if (response.status === 429) throw new ModrinthRateLimitError(applyRateLimit(response.headers.get("Retry-After")));
    if (!response.ok) throw new Error(`Content provider request failed (${response.status}).`);
    modrinthRateLimitCount = 0;
    return await response.json() as T;
  } catch (error) {
    if (timeoutController.signal.aborted && !signal?.aborted) throw new Error("Modrinth request timed out. Retry the request.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function requestSearchPage(url: string, signal?: AbortSignal) {
  const cached = modrinthSearchCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return waitForSharedRequest(Promise.resolve(cached.value), signal);
  if (cached) modrinthSearchCache.delete(url);

  let request = modrinthSearchRequests.get(url);
  if (!request) {
    request = requestJson<{ hits: ModrinthProjectResponse[]; total_hits?: number }>(url)
      .then((result) => {
        if (!result || !Array.isArray(result.hits)) throw new Error("Modrinth returned an invalid search response.");
        modrinthSearchCache.set(url, { expiresAt: Date.now() + MODRINTH_SEARCH_CACHE_MS, value: result });
        if (modrinthSearchCache.size > 100) {
          const oldestKey = modrinthSearchCache.keys().next().value;
          if (oldestKey !== undefined) modrinthSearchCache.delete(oldestKey);
        }
        return result;
      })
      .finally(() => { modrinthSearchRequests.delete(url); });
    modrinthSearchRequests.set(url, request);
  }
  return waitForSharedRequest(request, signal);
}

function normalizeProject(project: ModrinthProjectResponse, preferredType?: ContentProjectType): ContentProject {
  if (!project || typeof project !== "object") throw new Error("Modrinth returned an invalid project.");
  const projectType = typeof project.project_type === "string" ? project.project_type : "";
  const declaredTypes = new Set([projectType, ...(Array.isArray(project.all_project_types) ? project.all_project_types.filter((type): type is string => typeof type === "string") : [])]);
  const type = preferredType && declaredTypes.has(preferredType)
    ? preferredType
    : modrinthProjectTypes[projectType];
  if (!type) throw new Error(`Unsupported Modrinth content type: ${project.project_type}`);
  const id = project.project_id ?? project.id;
  if (typeof id !== "string" || !id.trim()) throw new Error("Modrinth returned a project without an ID.");
  if (typeof project.slug !== "string" || !project.slug.trim()) throw new Error("Modrinth returned a project without a slug.");
  if (typeof project.title !== "string" || !project.title.trim()) throw new Error("Modrinth returned a project without a title.");
  const categories = Array.isArray(project.categories) ? project.categories.filter((category): category is string => typeof category === "string") : [];
  const gameVersions = Array.isArray(project.game_versions) ? project.game_versions : Array.isArray(project.versions) ? project.versions : [];
  const loaders = Array.isArray(project.loaders) ? project.loaders : categories.filter((category) => ["fabric", "forge", "neoforge", "quilt"].includes(category));
  let iconUrl: string | null = null;
  if (typeof project.icon_url === "string") {
    try {
      const parsedIcon = new URL(project.icon_url);
      if (parsedIcon.protocol === "https:") iconUrl = parsedIcon.href;
    } catch {
      iconUrl = null;
    }
  }
  const followers = project.followers ?? project.follows;
  return {
    id,
    provider: "modrinth",
    slug: project.slug,
    type,
    title: project.title,
    description: typeof project.description === "string" ? project.description : "",
    author: typeof project.author === "string" && project.author.trim() ? project.author : typeof project.team === "string" && project.team.trim() ? project.team : "Unknown author",
    downloads: Number.isFinite(project.downloads) && project.downloads >= 0 ? project.downloads : null,
    followers: typeof followers === "number" && Number.isFinite(followers) && followers >= 0 ? followers : null,
    iconUrl,
    ...(Array.isArray(project.gallery) ? { gallery: project.gallery.flatMap((image): ContentGalleryImage[] => {
      try {
        const rawUrl = typeof image === "string" ? image : image.url;
        const imageUrl = new URL(rawUrl);
        return imageUrl.protocol === "https:"
          ? [{
            url: imageUrl.href,
            title: typeof image === "string" ? null : image.title ?? null,
            description: typeof image === "string" ? null : image.description ?? null,
            featured: typeof image === "string" ? imageUrl.href === project.featured_gallery : image.featured ?? false,
          }]
          : [];
      } catch {
        return [];
      }
    }) } : {}),
    body: project.body ?? null,
    categories,
    gameVersions: gameVersions.filter((version): version is string => typeof version === "string"),
    loaders: loaders.filter((loader): loader is string => typeof loader === "string"),
    clientSide: project.client_side ?? null,
    serverSide: project.server_side ?? null,
    pageUrl: `https://modrinth.com/${projectType}/${encodeURIComponent(project.slug)}`,
    publishedAt: typeof project.date_created === "string" ? project.date_created : "",
    updatedAt: typeof project.date_modified === "string" ? project.date_modified : "",
  };
}

function normalizeVersion(version: ModrinthVersionResponse): ContentVersion {
  const files: ContentFile[] = version.files.map((file) => ({
    filename: file.filename,
    url: file.url,
    primary: file.primary,
    size: file.size,
    sha1: file.hashes?.sha1 ?? null,
  }));
  return {
    id: version.id,
    projectId: version.project_id ?? null,
    name: version.name,
    versionNumber: version.version_number,
    gameVersions: version.game_versions,
    loaders: version.loaders,
    files,
    versionType: version.version_type ?? "release",
    changelog: version.changelog ?? null,
    dependencies: (version.dependencies ?? []).map((dependency): ContentDependency => ({
      projectId: dependency.project_id ?? null,
      versionId: dependency.version_id ?? null,
      type: dependency.dependency_type,
    })),
    publishedAt: version.date_published,
  };
}

const modrinthProvider: ContentProvider = {
  id: "modrinth",
  name: "Modrinth",
  available: true,
  async searchProjects(filters: ContentSearchFilters, signal?: AbortSignal) {
    if (filters.projectType === "world") return { projects: [], totalHits: 0 };
    const facets = [[`project_type:${filters.projectType}`]];
    if (filters.gameVersion) facets.push([`versions:${filters.gameVersion}`]);
    if ((filters.projectType === "mod" || filters.projectType === "modpack")
      && filters.loader && filters.loader !== "Any" && filters.loader !== "Vanilla") {
      facets.push([`categories:${filters.loader.toLowerCase()}`]);
    }
    if ((filters.projectType === "mod" || filters.projectType === "modpack") && filters.loader === "Vanilla") {
      facets.push(["categories:vanilla"]);
    }
    if (filters.category) facets.push([`categories:${filters.category}`]);
    if (filters.environment === "client" || filters.environment === "both") {
      facets.push(["client_side:required", "client_side:optional"]);
    }
    if (filters.environment === "server" || filters.environment === "both") {
      facets.push(["server_side:required", "server_side:optional"]);
    }
    const sortIndex = filters.sort === "followers" ? "follows" : filters.sort === "created" ? "newest" : filters.sort;
    const parameters = new URLSearchParams({
      query: filters.query,
      facets: JSON.stringify(facets),
      index: sortIndex,
      limit: String(filters.limit ?? 24),
      offset: String(filters.offset ?? 0),
    });
    const result = await requestSearchPage(`${MODRINTH_API}/search?${parameters}`, signal);
    const projects: ContentProject[] = [];
    for (const hit of result.hits) {
      if (!hit || typeof hit !== "object") continue;
      const declaredTypes = Array.isArray(hit.all_project_types) ? hit.all_project_types : [hit.project_type];
      if (!declaredTypes.includes(filters.projectType)) continue;
      try {
        projects.push(normalizeProject(hit, filters.projectType));
      } catch {
        continue;
      }
    }
    const page: ContentProjectSearchPage = {
      projects,
      totalHits: typeof result.total_hits === "number" && Number.isFinite(result.total_hits) ? Math.max(0, result.total_hits) : result.hits.length,
    };
    return page;
  },
  async getProject(projectId: string, signal?: AbortSignal) {
    const project = await requestJson<ModrinthProjectResponse>(`${MODRINTH_API}/project/${encodeURIComponent(projectId)}`, signal);
    let author = project.author;
    if (project.team) {
      try {
        const members = await requestJson<ModrinthTeamMemberResponse[]>(`${MODRINTH_API}/team/${encodeURIComponent(project.team)}/members`, signal);
        author = members.find((member) => member.role === "owner")?.user.name
          ?? members.find((member) => member.role === "owner")?.user.username
          ?? members[0]?.user.name
          ?? members[0]?.user.username
          ?? author;
      } catch {
        if (signal?.aborted) throw new DOMException("Request aborted", "AbortError");
      }
    }
    return normalizeProject({ ...project, author });
  },
  async getVersions(projectId: string, signal?: AbortSignal) {
    const versions = await requestJson<ModrinthVersionResponse[]>(`${MODRINTH_API}/project/${encodeURIComponent(projectId)}/version`, signal);
    return versions.map(normalizeVersion);
  },
  async getVersion(versionId: string, signal?: AbortSignal) {
    const version = await requestJson<ModrinthVersionResponse>(`${MODRINTH_API}/version/${encodeURIComponent(versionId)}`, signal);
    return normalizeVersion(version);
  },
  async getProjectGallery(projectId: string, signal?: AbortSignal) {
    const project = await requestJson<ModrinthProjectResponse>(`${MODRINTH_API}/project/${encodeURIComponent(projectId)}`, signal);
    return (project.gallery ?? []).flatMap((image): ContentGalleryImage[] => {
      const rawUrl = typeof image === "string" ? image : image.url;
      try {
        const imageUrl = new URL(rawUrl);
        return imageUrl.protocol === "https:"
          ? [{
            url: imageUrl.href,
            title: typeof image === "string" ? null : image.title ?? null,
            description: typeof image === "string" ? null : image.description ?? null,
            featured: typeof image === "string" ? imageUrl.href === project.featured_gallery : image.featured ?? false,
          }]
          : [];
      } catch {
        return [];
      }
    });
  },
  async getProjectCategories(projectType: ContentProjectType, signal?: AbortSignal) {
    const categories = await requestJson<ModrinthCategoryResponse[]>(`${MODRINTH_API}/tag/category`, signal);
    return categories
      .filter((category) => category.project_type === projectType)
      .flatMap((category): ContentCategory[] => {
        const name = typeof category.category === "string" ? category.category : category.name;
        return typeof name === "string" && name.trim()
          ? [{ name, projectTypes: [projectType], header: category.header }]
          : [];
      });
  },
};

const curseForgeProvider: ContentProvider = {
  id: "curseforge",
  name: "CurseForge",
  available: false,
  unavailableReason: "CurseForge API access requires an approved API key.",
  async searchProjects() { throw new Error(this.unavailableReason); },
  async getProject() { throw new Error(this.unavailableReason); },
  async getVersion() { throw new Error(this.unavailableReason); },
  async getVersions() { throw new Error(this.unavailableReason); },
  async getProjectGallery() { throw new Error(this.unavailableReason); },
  async getProjectCategories() { throw new Error(this.unavailableReason); },
};

export const contentProviders: Record<ContentProviderId, ContentProvider> = {
  modrinth: modrinthProvider,
  curseforge: curseForgeProvider,
};