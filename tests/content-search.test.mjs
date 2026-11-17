// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { contentProviders } from "../src/features/content/providers.ts";
import {
  browseCategoryToProjectType,
  ContentProjectSearchController,
  installedProjectInstances,
} from "../src/features/content/search.ts";

const wait = (milliseconds = 5) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function filters(overrides = {}) {
  return { query: "", projectType: "mod", sort: "downloads", ...overrides };
}

function project(id, overrides = {}) {
  return {
    id,
    provider: "modrinth",
    slug: id,
    type: "mod",
    title: id,
    description: "A test project",
    author: "Test author",
    downloads: 12,
    followers: 3,
    iconUrl: null,
    body: null,
    categories: ["fabric"],
    gameVersions: ["1.21.1"],
    loaders: ["fabric"],
    clientSide: "required",
    serverSide: "optional",
    pageUrl: `https://modrinth.com/mod/${id}`,
    publishedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

function page(projects, totalHits = projects.length) {
  return { projects, totalHits };
}

function controller(searchProjects, debounceMs = 0) {
  const states = [];
  const search = new ContentProjectSearchController(searchProjects, (state) => states.push(state), debounceMs);
  return { search, states, current: () => states.at(-1) };
}

function modrinthHit(overrides = {}) {
  return {
    project_id: "project-1",
    slug: "project-1",
    project_type: "mod",
    all_project_types: ["mod"],
    title: "Project One",
    description: "A real-shaped description",
    author: "Author One",
    downloads: 1200,
    followers: 75,
    icon_url: "https://cdn.modrinth.com/data/project-1/icon.png",
    categories: ["fabric", "utility"],
    game_versions: ["1.21.1"],
    loaders: ["fabric"],
    date_created: "2026-01-01T00:00:00Z",
    date_modified: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

async function withFetch(payload, action, status = 200, headers = {}) {
  const originalFetch = globalThis.fetch;
  let requestedUrl = null;
  globalThis.fetch = async (url) => {
    requestedUrl = new URL(url);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => headers[name] ?? headers[name.toLowerCase()] ?? null },
      json: async () => payload,
    };
  };
  try {
    return await action(() => requestedUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("all Browse categories map to their Modrinth project type", () => {
  assert.deepEqual(browseCategoryToProjectType, {
    Modpacks: "modpack",
    Mods: "mod",
    "Resource Packs": "resourcepack",
    Shaders: "shader",
    "Data Packs": "datapack",
    Worlds: "world",
  });
});

test("Browse result replacement and category feedback use shared motion tokens", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const foundation = readFileSync(new URL("../src/features/motion/foundation.css", import.meta.url), "utf8");
  const resultGrid = theme.match(/\.app-shell\[data-page="browse"\] \.browse-grid\s*\{([^}]+)\}/s)?.[1] ?? "";
  const tabButton = theme.match(/\.app-shell\[data-page="browse"\] \.browse-toolbar \.tab-button\s*\{([^}]+)\}/s)?.[1] ?? "";
  const resultKeyframe = foundation.match(/@keyframes fable-content-enter\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";

  assert.match(browseSource, /className=\{`browse-grid \$\{view\}`\}/);
  assert.match(browseSource, /className="empty-state"/);
  assert.match(resultGrid, /animation:\s*fable-content-enter/);
  assert.match(tabButton, /transition:\s*background-color var\(--transition-control\), border-color var\(--transition-control\), color var\(--transition-control\)/);
  assert.match(resultKeyframe, /opacity:\s*0/);
  assert.match(resultKeyframe, /transform:\s*translate3d\(/);
  assert.doesNotMatch(resultKeyframe, /width|height|grid-template/);
});

test("Browse project details open and close through the shared view transition", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  const openProject = browseSource.slice(browseSource.indexOf("const openProject"), browseSource.indexOf("const closeProject"));
  const closeProject = browseSource.slice(browseSource.indexOf("const closeProject"), browseSource.indexOf("const installModpack"));
  assert.match(browseSource, /import \{ transitionView \} from "\.\.\/features\/motion\/viewTransitions\.ts"/);
  assert.match(openProject, /transitionView\(\(\) => setActiveProject\(project\)\)/);
  assert.match(closeProject, /transitionView\(\(\) => \{\s*setActiveProject\(null\);\s*onInitialProjectClose\(\);\s*\}\)/);
});

test("search queries are trimmed before reaching the provider", async () => {
  let received;
  const { search, current } = controller(async (request) => {
    received = request;
    return page([project("sodium")]);
  });
  search.schedule(filters({ query: "  sodium  " }));
  await wait();
  assert.equal(received.query, "sodium");
  assert.equal(current().projects[0].id, "sodium");
  search.dispose();
});

test("the empty query loads the real default page once and whitespace does not duplicate it", async () => {
  let calls = 0;
  const { search, current } = controller(async () => {
    calls += 1;
    return page([project("popular")]);
  });
  search.schedule(filters());
  search.schedule(filters({ query: "   " }));
  await wait();
  assert.equal(calls, 1);
  assert.equal(current().projects[0].id, "popular");
  search.dispose();
});

test("debounce issues one request for the final keystroke", async () => {
  const received = [];
  const { search } = controller(async (request) => {
    received.push(request.query);
    return page([]);
  }, 35);
  search.schedule(filters({ query: "s" }));
  await wait(12);
  search.schedule(filters({ query: "so" }));
  await wait(12);
  search.schedule(filters({ query: "sod" }));
  await wait(15);
  assert.deepEqual(received, []);
  await wait(30);
  assert.deepEqual(received, ["sod"]);
  search.dispose();
});

test("single-character accidental queries do not reach Modrinth", async () => {
  let calls = 0;
  const { search, current } = controller(async () => {
    calls += 1;
    return page([]);
  });
  search.schedule(filters({ query: "x" }));
  await wait();
  assert.equal(calls, 0);
  assert.equal(current().needsLongerQuery, true);
  search.dispose();
});

test("a stale response cannot replace a newer query result", async () => {
  const pending = new Map();
  const { search, current } = controller((request) => new Promise((resolve) => pending.set(request.query, resolve)));
  search.schedule(filters({ query: "first" }));
  await wait();
  search.schedule(filters({ query: "second" }));
  await wait();
  pending.get("second")(page([project("second")]));
  await wait();
  pending.get("first")(page([project("first")]));
  await wait();
  assert.deepEqual(current().projects.map((item) => item.id), ["second"]);
  search.dispose();
});

test("Modrinth metadata maps into the existing project model", async () => {
  const coverUrl = "https://cdn.modrinth.com/data/project-1/images/cover.webp";
  const result = await withFetch({ hits: [modrinthHit({ gallery: [coverUrl], featured_gallery: coverUrl })], total_hits: 1 }, async () =>
    contentProviders.modrinth.searchProjects(filters({ query: "project" })));
  assert.equal(result.totalHits, 1);
  assert.deepEqual(result.projects[0], {
    id: "project-1",
    provider: "modrinth",
    slug: "project-1",
    type: "mod",
    title: "Project One",
    description: "A real-shaped description",
    author: "Author One",
    downloads: 1200,
    followers: 75,
    iconUrl: "https://cdn.modrinth.com/data/project-1/icon.png",
    gallery: [{ url: coverUrl, title: null, description: null, featured: true }],
    body: null,
    categories: ["fabric", "utility"],
    gameVersions: ["1.21.1"],
    loaders: ["fabric"],
    clientSide: null,
    serverSide: null,
    pageUrl: "https://modrinth.com/mod/project-1",
    publishedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  });
});

test("Minecraft version filters are sent as server-side facets", async () => {
  await withFetch({ hits: [], total_hits: 0 }, async (getUrl) => {
    await contentProviders.modrinth.searchProjects(filters({ gameVersion: "1.21.1" }));
    const facets = JSON.parse(getUrl().searchParams.get("facets"));
    assert.ok(facets.flat().includes("versions:1.21.1"));
  });
});

test("loader filters are sent as server-side facets", async () => {
  await withFetch({ hits: [], total_hits: 0 }, async (getUrl) => {
    await contentProviders.modrinth.searchProjects(filters({ loader: "NeoForge" }));
    const facets = JSON.parse(getUrl().searchParams.get("facets"));
    assert.ok(facets.flat().includes("categories:neoforge"));
  });
});

test("sort changes perform a fresh first-page request and clear old results", async () => {
  const requests = [];
  const { search, current } = controller(async (request) => {
    requests.push(request);
    return page([project(`${request.sort}-${request.offset}`)], 48);
  });
  search.schedule(filters({ query: "sodium" }));
  await wait();
  await search.loadMore();
  assert.equal(current().projects.length, 2);
  search.schedule(filters({ query: "sodium", sort: "followers" }));
  assert.deepEqual(current().projects, []);
  await wait();
  assert.equal(requests.at(-1).sort, "followers");
  assert.equal(requests.at(-1).offset, 0);
  search.dispose();
});

test("supported sort values map to Modrinth's server-side sort indexes", async () => {
  await withFetch({ hits: [], total_hits: 0 }, async (getUrl) => {
    await contentProviders.modrinth.searchProjects(filters({ sort: "followers" }));
    assert.equal(getUrl().searchParams.get("index"), "follows");
  });
  await withFetch({ hits: [], total_hits: 0 }, async (getUrl) => {
    await contentProviders.modrinth.searchProjects(filters({ sort: "created" }));
    assert.equal(getUrl().searchParams.get("index"), "newest");
  });
});

test("Modrinth category tags map their actual name field into Browse options", async () => {
  const result = await withFetch([
    { project_type: "mod", name: "adventure", header: "categories" },
    { project_type: "shader", name: "realistic", header: "categories" },
  ], async () => contentProviders.modrinth.getProjectCategories("mod"));
  assert.deepEqual(result, [{ name: "adventure", projectTypes: ["mod"], header: "categories" }]);
});

test("pagination requests the next server offset and appends its page", async () => {
  const requests = [];
  const { search, current } = controller(async (request) => {
    requests.push(request);
    return request.offset === 0 ? page([project("one")], 2) : page([project("two")], 2);
  });
  search.schedule(filters());
  await wait();
  await search.loadMore();
  assert.equal(requests[1].offset, 1);
  assert.deepEqual(current().projects.map((item) => item.id), ["one", "two"]);
  assert.equal(current().hasMore, false);
  search.dispose();
});

test("concurrent load-more requests are prevented", async () => {
  let pageCalls = 0;
  let finishPage;
  const { search } = controller((request) => {
    if (request.offset === 0) return Promise.resolve(page([project("one")], 3));
    pageCalls += 1;
    return new Promise((resolve) => { finishPage = resolve; });
  });
  search.schedule(filters());
  await wait();
  const first = search.loadMore();
  const second = search.loadMore();
  assert.equal(pageCalls, 1);
  finishPage(page([project("two")], 3));
  await Promise.all([first, second]);
  search.dispose();
});

test("duplicate project records across pages are not duplicated in results", async () => {
  const { search, current } = controller((request) => Promise.resolve(request.offset === 0
    ? page([project("same")], 2)
    : page([project("same")], 2)));
  search.schedule(filters());
  await wait();
  await search.loadMore();
  assert.equal(current().projects.length, 1);
  assert.equal(current().hasMore, false);
  search.dispose();
});

test("provider-reported end of results stops pagination", async () => {
  let calls = 0;
  const { search, current } = controller(async (request) => {
    calls += 1;
    return request.offset === 0 ? page([project("one")], 30) : page([], 30);
  });
  search.schedule(filters());
  await wait();
  await search.loadMore();
  assert.equal(current().hasMore, false);
  await search.loadMore();
  assert.equal(calls, 2);
  search.dispose();
});

test("an empty result set is represented as a completed search", async () => {
  const { search, current } = controller(async () => page([], 0));
  search.schedule(filters({ query: "no such project" }));
  await wait();
  assert.deepEqual(current().projects, []);
  assert.equal(current().isSearching, false);
  assert.equal(current().hasMore, false);
  search.dispose();
});

test("network errors remain errors instead of becoming empty results", async () => {
  const { search, current } = controller(async () => { throw new TypeError("fetch failed"); });
  search.schedule(filters({ query: "sodium" }));
  await wait();
  assert.match(current().error, /Unable to load Modrinth results/);
  assert.deepEqual(current().projects, []);
  search.dispose();
});

test("retry repeats the current query and filters", async () => {
  const requests = [];
  const { search, current } = controller(async (request) => {
    requests.push(request);
    if (requests.length === 1) throw new Error("temporary API failure");
    return page([project("recovered")]);
  });
  search.schedule(filters({ query: "sodium", gameVersion: "1.21.1", loader: "Fabric" }));
  await wait();
  search.retry();
  await wait();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].query, "sodium");
  assert.equal(requests[1].gameVersion, "1.21.1");
  assert.equal(requests[1].loader, "Fabric");
  assert.equal(current().projects[0].id, "recovered");
  search.dispose();
});

test("rate-limited searches retry automatically with backoff and ignore repeated Retry clicks", async () => {
  let calls = 0;
  const { search, current } = controller(async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("Modrinth is rate limiting requests."), { retryAfterMs: 0 });
    return page([project("recovered")]);
  });
  search.schedule(filters({ query: "rate-limited" }));
  await wait();
  assert.equal(calls, 1);
  assert.match(current().error, /rate limiting/i);
  search.retry();
  search.retry();
  await wait(100);
  assert.equal(calls, 1);
  await wait(1_000);
  assert.equal(calls, 2);
  assert.equal(current().projects[0].id, "recovered");
  search.dispose();
});

test("Worlds stay unavailable without issuing a provider request", async () => {
  let calls = 0;
  const { search, current } = controller(async () => {
    calls += 1;
    return page([]);
  });
  search.schedule(filters({ projectType: browseCategoryToProjectType.Worlds }));
  await wait();
  assert.equal(calls, 0);
  assert.deepEqual(current().projects, []);
  search.dispose();
});

test("malformed hits and unsafe icon URLs are safely ignored or normalized", async () => {
  const result = await withFetch({
    hits: [null, modrinthHit({ project_id: "bad", title: "" }), modrinthHit({ project_id: "safe", icon_url: "javascript:alert(1)", slug: "safe/slug" })],
    total_hits: 3,
  }, async () => contentProviders.modrinth.searchProjects(filters({ query: "malformed-hits" })));
  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].iconUrl, null);
  assert.equal(result.projects[0].pageUrl, "https://modrinth.com/mod/safe%2Fslug");
});

test("a malformed top-level search response is reported instead of treated as empty", async () => {
  await withFetch({ hits: null, total_hits: 0 }, async () => {
    await assert.rejects(contentProviders.modrinth.searchProjects(filters({ query: "malformed-response" })), /invalid search response/i);
  });
});

test("provider pagination sends offset and uses Modrinth total_hits", async () => {
  await withFetch({ hits: [modrinthHit()], total_hits: 120, offset: 24 }, async (getUrl) => {
    const result = await contentProviders.modrinth.searchProjects(filters({ offset: 24 }));
    assert.equal(getUrl().searchParams.get("offset"), "24");
    assert.equal(result.totalHits, 120);
  });
});

test("provider returns an empty page for Worlds without requesting Modrinth", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("unexpected request"); };
  try {
    assert.deepEqual(await contentProviders.modrinth.searchProjects(filters({ projectType: "world" })), { projects: [], totalHits: 0 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("identical simultaneous Modrinth searches share one request", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let resolveResponse;
  globalThis.fetch = async () => {
    calls += 1;
    return new Promise((resolve) => { resolveResponse = resolve; });
  };
  try {
    const first = contentProviders.modrinth.searchProjects(filters({ query: "deduplicated" }));
    const second = contentProviders.modrinth.searchProjects(filters({ query: "deduplicated" }));
    assert.equal(calls, 1);
    resolveResponse({ ok: true, status: 200, json: async () => ({ hits: [modrinthHit()], total_hits: 1 }) });
    const [firstPage, secondPage] = await Promise.all([first, second]);
    assert.deepEqual(firstPage, secondPage);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recent Modrinth Browse search results are cached", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ hits: [modrinthHit()], total_hits: 1 }) };
  };
  try {
    const requestFilters = filters({ query: "cached-results" });
    await contentProviders.modrinth.searchProjects(requestFilters);
    await contentProviders.modrinth.searchProjects(requestFilters);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("installed indicators match only the exact provider, project, and content type", () => {
  const target = project("shared", { type: "mod" });
  const matches = installedProjectInstances(target, [
    { name: "A", installedContent: [{ provider: "modrinth", projectId: "shared", contentType: "mod" }] },
    { name: "B", installedContent: [{ provider: "curseforge", projectId: "shared", contentType: "mod" }] },
    { name: "C", installedContent: [{ provider: "modrinth", projectId: "shared", contentType: "shader" }] },
    { name: "D", installedContent: [{ provider: "modrinth", projectId: "shared", contentType: "mod" }] },
  ]);
  assert.deepEqual(matches.map((instance) => instance.name), ["A", "D"]);
});

test("instance compatibility filters remain explicit in global search requests", async () => {
  await withFetch({ hits: [], total_hits: 0 }, async (getUrl) => {
    await contentProviders.modrinth.searchProjects(filters({ gameVersion: "1.20.1", loader: "Fabric" }));
    const facets = JSON.parse(getUrl().searchParams.get("facets"));
    assert.ok(facets.flat().includes("versions:1.20.1"));
    assert.ok(facets.flat().includes("categories:fabric"));
  });
});

test("request timeouts are surfaced as retryable Modrinth errors", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (_url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  });
  globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback, delay === 15_000 ? 0 : delay, ...args);
  try {
    await assert.rejects(contentProviders.modrinth.searchProjects(filters()), /request timed out/i);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("HTTP 429 is surfaced explicitly and honors Retry-After", async () => {
  await withFetch({}, async () => {
    await assert.rejects(
      contentProviders.modrinth.searchProjects(filters({ query: "explicit-rate-limit" })),
      (error) => {
        assert.equal(error.name, "ModrinthRateLimitError");
        assert.ok(error.retryAfterMs >= 1_900 && error.retryAfterMs <= 2_000);
        return true;
      },
    );
  }, 429, { "Retry-After": "2" });
});
