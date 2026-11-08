import assert from "node:assert/strict";
import test from "node:test";
import { contentProviders } from "../src/features/content/providers.ts";
import {
  getFeaturedArtworkUrls,
  getNextFeaturedIndex,
  cacheFeaturedModpacks,
  getCachedFeaturedModpacks,
  invalidateFeaturedModpacksCache,
  randomizeFeaturedCandidates,
  resolveFeaturedModpacks,
} from "../src/features/content/featured.ts";

function project(overrides = {}) {
  return {
    id: "pack-1",
    provider: "modrinth",
    slug: "pack-1",
    type: "modpack",
    title: "Pack One",
    description: "A useful modpack description.",
    author: "Author",
    downloads: 1000,
    followers: 50,
    iconUrl: "https://cdn.example/icon.png",
    gallery: [],
    body: null,
    categories: [],
    gameVersions: [],
    loaders: [],
    clientSide: null,
    serverSide: null,
    pageUrl: "https://modrinth.com/modpack/pack-1",
    publishedAt: "",
    updatedAt: "",
    ...overrides,
  };
}

test("featured search uses Modrinth's modpack facet and downloads ranking", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl;
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response(JSON.stringify({
      hits: [
        {
          project_id: "pack-1",
          slug: "pack-1",
          project_type: "modpack",
          title: "Pack One",
          description: "A useful modpack.",
          downloads: 500,
          date_created: "2024-01-01T00:00:00Z",
          date_modified: "2024-01-02T00:00:00Z",
        },
        {
          project_id: "mod-1",
          slug: "mod-1",
          project_type: "mod",
          title: "Mod One",
          description: "A mod.",
          downloads: 5000,
          date_created: "2024-01-01T00:00:00Z",
          date_modified: "2024-01-02T00:00:00Z",
        },
      ],
      total_hits: 2,
    }), { status: 200 });
  };

  try {
    const page = await contentProviders.modrinth.searchProjects({
      query: "featured-regression-case",
      projectType: "modpack",
      sort: "downloads",
      limit: 100,
      offset: 0,
    });
    assert.equal(requestUrl.pathname, "/v2/search");
    assert.equal(requestUrl.searchParams.get("index"), "downloads");
    assert.deepEqual(JSON.parse(requestUrl.searchParams.get("facets")), [["project_type:modpack"]]);
    assert.equal(requestUrl.searchParams.get("limit"), "100");
    assert.deepEqual(page.projects.map(({ id }) => id), ["pack-1"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("featured resolution deduplicates candidates and skips projects without valid metadata or artwork", async () => {
  const candidates = [
    project(),
    project(),
    project({ id: "pack-2" }),
    project({ id: "pack-3" }),
    project({ id: "pack-4" }),
    project({ id: "pack-5" }),
    project({ id: "pack-6" }),
  ];
  const calls = [];
  const provider = {
    ...contentProviders.modrinth,
    getProject: async (id) => {
      calls.push(id);
      if (id === "pack-2") return project({ id, gallery: [], iconUrl: null });
      return project({ id, title: id });
    },
  };

  const featured = await resolveFeaturedModpacks(provider, candidates);

  assert.equal(featured.length, 5);
  assert.deepEqual(featured.map(({ project: item }) => item.id), ["pack-1", "pack-3", "pack-4", "pack-5", "pack-6"]);
  assert.deepEqual(calls, ["pack-1", "pack-2", "pack-3", "pack-4", "pack-5", "pack-6"]);
  assert.ok(featured.every(({ artworkUrls }) => artworkUrls.includes("https://cdn.example/icon.png")));
});

test("featured artwork prefers marked gallery art and falls back to the project icon", () => {
  const item = project({
    gallery: [
      { url: "https://cdn.example/other.jpg", featured: false },
      { url: "https://cdn.example/featured.jpg", featured: true },
      { url: "http://cdn.example/insecure.jpg", featured: true },
    ],
  });
  assert.deepEqual(getFeaturedArtworkUrls(item), [
    "https://cdn.example/featured.jpg",
    "https://cdn.example/other.jpg",
    "https://cdn.example/icon.png",
  ]);
});

test("carousel index wraps in both directions and handles empty and single-slide states", () => {
  assert.equal(getNextFeaturedIndex(0, -1, 5), 4);
  assert.equal(getNextFeaturedIndex(4, 1, 5), 0);
  assert.equal(getNextFeaturedIndex(0, 1, 1), 0);
  assert.equal(getNextFeaturedIndex(0, -1, 0), 0);
});

test("featured candidate randomization shuffles unique modpacks and excludes other types", () => {
  const candidates = [
    project({ id: "pack-1" }),
    project({ id: "pack-2" }),
    project({ id: "pack-3" }),
    project({ id: "pack-4" }),
    project({ id: "pack-5" }),
    project({ id: "pack-6" }),
    project({ id: "pack-1" }),
    project({ id: "mod-1", type: "mod" }),
  ];
  const first = randomizeFeaturedCandidates(candidates, () => 0);
  const second = randomizeFeaturedCandidates(candidates, () => 0.5);

  assert.equal(first.length, 6);
  assert.equal(new Set(first.map(({ id }) => id)).size, 6);
  assert.ok(first.every(({ type }) => type === "modpack"));
  assert.notDeepEqual(first.map(({ id }) => id), second.map(({ id }) => id));
});

test("featured results stay cached for the app session until explicit retry invalidates them", () => {
  const slides = [{ project: project(), artworkUrls: ["https://cdn.example/featured.jpg"] }];
  cacheFeaturedModpacks(slides);
  const cache = getCachedFeaturedModpacks();
  assert.deepEqual(cache?.projects, slides);
  assert.equal(getCachedFeaturedModpacks(), cache);

  invalidateFeaturedModpacksCache();
  assert.equal(getCachedFeaturedModpacks(), null);
});

test("featured resolution tolerates empty and fewer-than-five valid modpack pools", async () => {
  const candidates = [project({ id: "pack-1" }), project({ id: "pack-2" }), project({ id: "pack-1" })];
  const provider = {
    ...contentProviders.modrinth,
    getProject: async (id) => project({ id, slug: id }),
  };

  const featured = await resolveFeaturedModpacks(provider, candidates);
  assert.deepEqual(featured.map(({ project: item }) => item.id), ["pack-1", "pack-2"]);
  assert.deepEqual(await resolveFeaturedModpacks(provider, []), []);
});

test("featured resolution reports API failure without replacing the existing session cache", async () => {
  const slides = [{ project: project(), artworkUrls: ["https://cdn.example/featured.jpg"] }];
  cacheFeaturedModpacks(slides);
  const provider = { ...contentProviders.modrinth, getProject: async () => { throw new Error("offline"); } };

  await assert.rejects(resolveFeaturedModpacks(provider, [project()]), /Unable to resolve Modrinth featured modpacks/i);
  assert.deepEqual(getCachedFeaturedModpacks()?.projects, slides);
});
