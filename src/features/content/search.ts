// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { BrowseCategory, Instance } from "../../types/instance";
import type { ContentProject, ContentProjectSearchPage, ContentProjectType, ContentProvider, ContentSearchFilters } from "./types";

export const CONTENT_SEARCH_DEBOUNCE_MS = 300;
export const MIN_CONTENT_SEARCH_LENGTH = 2;
const MAX_AUTOMATIC_RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_BACKOFF_BASE_MS = 1_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 30_000;

export const browseCategoryToProjectType: Record<BrowseCategory, ContentProjectType> = {
  Modpacks: "modpack",
  Mods: "mod",
  "Resource Packs": "resourcepack",
  Shaders: "shader",
  "Data Packs": "datapack",
  Worlds: "world",
};

export type SearchResultsHeadingKey = "downloads" | "updated" | "created" | "followers" | "relevance";

export function getSearchResultsHeadingKey(sort: ContentSearchFilters["sort"]): SearchResultsHeadingKey {
  switch (sort) {
    case "downloads": return "downloads";
    case "updated": return "updated";
    case "created": return "created";
    case "followers": return "followers";
    case "relevance": return "relevance";
  }
}

export function installedProjectInstances(project: ContentProject, instances: Instance[]) {
  return instances.filter((instance) => instance.installedContent.some((content) =>
    content.provider === project.provider
    && content.projectId === project.id
    && content.contentType === project.type));
}

export interface ContentProjectSearchState {
  projects: ContentProject[];
  totalHits: number;
  isSearching: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  needsLongerQuery: boolean;
  error: string | null;
  loadMoreError: string | null;
}

export const emptyContentProjectSearchState: ContentProjectSearchState = {
  projects: [],
  totalHits: 0,
  isSearching: false,
  isLoadingMore: false,
  hasMore: false,
  needsLongerQuery: false,
  error: null,
  loadMoreError: null,
};

function normalizedError(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/429|rate.?limit/i.test(message)) return "Modrinth is rate limiting requests. Please retry shortly.";
  const status = message.match(/\b([45]\d\d)\b/)?.[1];
  return status
    ? `Unable to load Modrinth results (HTTP ${status}). Retry the search.`
    : "Unable to load Modrinth results. Check your connection and retry.";
}

function searchKey(filters: ContentSearchFilters) {
  return JSON.stringify([
    filters.query,
    filters.projectType,
    filters.gameVersion ?? "",
    filters.loader ?? "",
    filters.category ?? "",
    filters.environment ?? "any",
    filters.sort,
    filters.limit ?? 24,
  ]);
}

function appendUniqueProjects(current: ContentProject[], incoming: ContentProject[]) {
  const seen = new Set(current.map((project) => `${project.provider}:${project.id}`));
  return [...current, ...incoming.filter((project) => {
    const key = `${project.provider}:${project.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  })];
}

export class ContentProjectSearchController {
  private state = emptyContentProjectSearchState;
  private filters: ContentSearchFilters | null = null;
  private filtersKey: string | null = null;
  private activeController: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private requestId = 0;
  private nextOffset = 0;
  private automaticRateLimitRetries = 0;
  private loadingMore = false;
  private disposed = false;
  private readonly searchProjects: ContentProvider["searchProjects"];
  private readonly onStateChange: (state: ContentProjectSearchState) => void;
  private readonly debounceMs: number;

  constructor(
    searchProjects: ContentProvider["searchProjects"],
    onStateChange: (state: ContentProjectSearchState) => void,
    debounceMs = CONTENT_SEARCH_DEBOUNCE_MS,
  ) {
    this.searchProjects = searchProjects;
    this.onStateChange = onStateChange;
    this.debounceMs = debounceMs;
  }

  schedule(filters: ContentSearchFilters, delayMs = this.debounceMs) {
    if (this.disposed) return;
    const normalizedFilters = { ...filters, query: filters.query.trim(), offset: 0 };
    const key = searchKey(normalizedFilters);
    if (key === this.filtersKey) return;

    this.filtersKey = key;
    this.filters = normalizedFilters;
    this.cancelActiveRequest();
    this.automaticRateLimitRetries = 0;
    const requestId = ++this.requestId;
    this.nextOffset = 0;
    this.loadingMore = false;

    if (normalizedFilters.projectType === "world") {
      this.publish(emptyContentProjectSearchState);
      return;
    }
    if (normalizedFilters.query.length > 0 && normalizedFilters.query.length < MIN_CONTENT_SEARCH_LENGTH) {
      this.publish({ ...emptyContentProjectSearchState, needsLongerQuery: true });
      return;
    }

    this.publish({ ...emptyContentProjectSearchState, isSearching: true });
    this.timer = setTimeout(() => {
      this.timer = null;
      const controller = new AbortController();
      this.activeController = controller;
      void this.searchFirstPage(normalizedFilters, requestId, controller);
    }, delayMs);
  }

  async loadMore() {
    if (this.disposed || !this.filters || this.loadingMore || this.state.isSearching || !this.state.hasMore) return;
    const requestId = this.requestId;
    const offset = this.nextOffset;
    const controller = new AbortController();
    this.activeController = controller;
    this.loadingMore = true;
    this.publish({ ...this.state, isLoadingMore: true, loadMoreError: null });

    try {
      const page = await this.searchProjects({ ...this.filters, offset }, controller.signal);
      if (requestId !== this.requestId || controller.signal.aborted) return;
      const validPage = this.validPage(page);
      this.nextOffset = offset + validPage.projects.length;
      const hasMore = validPage.projects.length > 0 && this.nextOffset < validPage.totalHits;
      this.publish({
        ...this.state,
        projects: appendUniqueProjects(this.state.projects, validPage.projects),
        totalHits: validPage.totalHits,
        hasMore,
        isLoadingMore: false,
        loadMoreError: null,
      });
    } catch (error) {
      if (requestId === this.requestId && !controller.signal.aborted) {
        this.publish({ ...this.state, isLoadingMore: false, loadMoreError: normalizedError(error) });
        this.scheduleAutomaticRateLimitRetry(error, requestId, () => { void this.loadMore(); });
      }
    } finally {
      if (requestId === this.requestId) {
        this.loadingMore = false;
        if (this.activeController === controller) this.activeController = null;
        if (this.state.isLoadingMore) this.publish({ ...this.state, isLoadingMore: false });
      }
    }
  }

  retry() {
    if (this.disposed) return;
    if (this.retryTimer !== null) return;
    if (this.state.loadMoreError) {
      void this.loadMore();
      return;
    }
    if (!this.filters) return;
    const filters = this.filters;
    this.filtersKey = null;
    this.schedule(filters, 0);
  }

  clear() {
    if (this.disposed) return;
    this.filters = null;
    this.filtersKey = null;
    this.cancelActiveRequest();
    this.requestId += 1;
    this.nextOffset = 0;
    this.loadingMore = false;
    this.publish(emptyContentProjectSearchState);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelActiveRequest();
    this.requestId += 1;
  }

  private async searchFirstPage(filters: ContentSearchFilters, requestId: number, controller: AbortController) {
    try {
      const page = await this.searchProjects({ ...filters, offset: 0 }, controller.signal);
      if (requestId !== this.requestId || controller.signal.aborted) return;
      const validPage = this.validPage(page);
      this.nextOffset = validPage.projects.length;
      this.publish({
        projects: validPage.projects,
        totalHits: validPage.totalHits,
        isSearching: false,
        isLoadingMore: false,
        hasMore: validPage.projects.length > 0 && this.nextOffset < validPage.totalHits,
        needsLongerQuery: false,
        error: null,
        loadMoreError: null,
      });
      this.automaticRateLimitRetries = 0;
    } catch (error) {
      if (requestId === this.requestId && !controller.signal.aborted) {
        this.publish({ ...emptyContentProjectSearchState, error: normalizedError(error) });
        this.scheduleAutomaticRateLimitRetry(error, requestId, () => {
          if (!this.filters) return;
          this.publish({ ...emptyContentProjectSearchState, isSearching: true });
          const retryController = new AbortController();
          this.activeController = retryController;
          void this.searchFirstPage(this.filters, requestId, retryController);
        });
      }
    } finally {
      if (requestId === this.requestId && this.activeController === controller) this.activeController = null;
    }
  }

  private validPage(page: ContentProjectSearchPage): ContentProjectSearchPage {
    if (!page || !Array.isArray(page.projects)) throw new Error("Modrinth returned an invalid search response.");
    return {
      projects: page.projects,
      totalHits: Number.isFinite(page.totalHits) ? Math.max(0, page.totalHits) : page.projects.length,
    };
  }

  private scheduleAutomaticRateLimitRetry(error: unknown, requestId: number, retry: () => void) {
    if (!error || typeof error !== "object" || !("retryAfterMs" in error)) return;
    const retryAfterMs = error.retryAfterMs;
    if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return;
    if (this.automaticRateLimitRetries >= MAX_AUTOMATIC_RATE_LIMIT_RETRIES) return;
    const exponentialDelay = Math.min(
      RATE_LIMIT_BACKOFF_BASE_MS * 2 ** this.automaticRateLimitRetries,
      RATE_LIMIT_BACKOFF_MAX_MS,
    );
    const delay = Math.max(retryAfterMs, exponentialDelay);
    this.automaticRateLimitRetries += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.disposed && requestId === this.requestId) retry();
    }, delay);
  }

  private publish(state: ContentProjectSearchState) {
    this.state = state;
    this.onStateChange(state);
  }

  private cancelActiveRequest() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.activeController?.abort();
    this.activeController = null;
  }
}
