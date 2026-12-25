// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("Home carousel slide and asynchronous result cards use centralized content motion", () => {
  const home = readFileSync(new URL("../src/pages/Home.tsx", import.meta.url), "utf8");
  const stylesheet = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
  const heroContent = stylesheet.match(/\.app-shell\[data-page="home"\] \.featured-modpack-content\s*\{([^}]+)\}/s)?.[1] ?? "";
  const resultCard = stylesheet.match(/\.app-shell\[data-page="home"\] \.featured-card\s*\{([^}]+)\}/s)?.[1] ?? "";

  assert.match(home, /className="featured-modpack-content"\s*key=\{activeFeatured\.project\.id\}/);
  assert.match(heroContent, /animation:\s*featured-modpack-enter var\(--fable-motion-duration-normal\) var\(--fable-motion-easing-standard\) both/);
  assert.match(resultCard, /animation:\s*fable-content-enter var\(--fable-motion-duration-fast\) var\(--fable-motion-easing-standard\) both/);
});

test("Home featured carousel gives unavailable artwork a deliberate block-texture fallback", () => {
  const home = readFileSync(new URL("../src/pages/Home.tsx", import.meta.url), "utf8");
  const stylesheet = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
  const fallback = stylesheet.match(/\.app-shell\[data-page="home"\] \.featured-modpack-carousel\.is-artwork-unavailable\s*\{([^}]+)\}/s)?.[1] ?? "";

  assert.match(home, /className=\{`featured-modpack-carousel\$\{activeArtworkUrl \? "" : " is-artwork-unavailable"\}`\}/);
  assert.match(fallback, /repeating-linear-gradient\(0deg/);
  assert.match(fallback, /repeating-linear-gradient\(90deg/);
});

test("Home removes quick actions and gives the featured carousel screenshot proportions", () => {
  const home = readFileSync(new URL("../src/pages/Home.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const stylesheet = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
  const theme = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
  const carouselRule = stylesheet.match(/\.app-shell\[data-page="home"\] \.featured-modpack-carousel,\s*\.app-shell\[data-page="home"\] \.featured-modpack-skeleton,[\s\S]*?\{([^}]+)\}/s)?.[1] ?? "";
  const homeGridRule = [...stylesheet.matchAll(/\.app-shell\[data-page="home"\] \.featured-grid\s*\{([^}]+)\}/g)].at(-2)?.[1] ?? "";
  const homeArtRule = [...stylesheet.matchAll(/\.app-shell\[data-page="home"\] \.featured-art\s*\{([^}]+)\}/g)].at(-1)?.[1] ?? "";
    const sharedWorkspaceRule = theme.match(/\.app-shell\[data-page\] \.app-workspace\s*\{([^}]+)\}/)?.[1] ?? "";
  const homePageRule = [...theme.matchAll(/\.app-shell\[data-page\] \.home-page\s*\{([^}]+)\}/g)].at(-3)?.[1] ?? "";
  const welcomeRule = [...theme.matchAll(/\.app-shell\[data-page\] \.home-welcome\s*\{([^}]+)\}/g)].at(-1)?.[1] ?? "";
  const welcomeHeadingRule = [...theme.matchAll(/\.app-shell\[data-page\] \.home-welcome h1\s*\{([^}]+)\}/g)].at(-2)?.[1] ?? "";
  const mediumCarouselRule = stylesheet.match(/@media \(max-width:\s*1365px\) and \(min-width:\s*761px\)\s*\{\s*\.app-shell\[data-page="home"\] \.featured-modpack-carousel,[\s\S]*?\{([^}]+)\}/)?.[1] ?? "";
  const compactGridRule = theme.match(/@media \(max-width:\s*900px\)\s*\{[\s\S]*?\.app-shell\[data-page="home"\] \.featured-grid\s*\{([^}]+)\}/)?.[1] ?? "";
  const narrowGridRule = theme.match(/@media \(max-width:\s*680px\)\s*\{[\s\S]*?\.app-shell\[data-page="home"\] \.featured-grid\s*\{([^}]+)\}/)?.[1] ?? "";
  const narrowArtRule = theme.match(/@media \(max-width:\s*680px\)\s*\{[\s\S]*?\.app-shell\[data-page="home"\] \.featured-art\s*\{([^}]+)\}/)?.[1] ?? "";
  const homeCalls = [...app.matchAll(/return <Home([\s\S]*?)\/>;/g)].map(([, props]) => props);
  const greetingIndex = home.indexOf('<header className="home-welcome">');
  const carouselIndex = home.indexOf('<section className="featured-modpack-section"');
  const downloadsIndex = home.indexOf('<section className="featured-section"');

  assert.doesNotMatch(home, /QuickActions|home-quick-actions|Create New Instance|Explore Modpacks|Change Your Skin/);
  assert.ok(homeCalls.length > 0);
  assert.ok(homeCalls.every((props) => !/\bonCreate=/.test(props)));
  assert.ok(greetingIndex >= 0 && greetingIndex < carouselIndex);
  assert.ok(carouselIndex < downloadsIndex);
  assert.match(carouselRule, /aspect-ratio:\s*4\.35\s*\/\s*1/);
  assert.match(carouselRule, /min-height:\s*280px/);
  assert.match(homeGridRule, /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*240px\),\s*1fr\)\)/);
  assert.match(homeArtRule, /aspect-ratio:\s*1\.5/);
    assert.match(sharedWorkspaceRule, /grid-template-columns:\s*var\(--sidebar-width\)\s+minmax\(0,\s*1fr\)/);
  assert.match(homePageRule, /padding:\s*32px\s+15px\s+30px/);
  assert.match(welcomeRule, /margin:\s*0\s+0\s+3px/);
  assert.match(welcomeHeadingRule, /font-size:\s*30px/);
  assert.match(welcomeHeadingRule, /line-height:\s*1\.15/);
  assert.match(mediumCarouselRule, /aspect-ratio:\s*auto/);
  assert.match(mediumCarouselRule, /min-height:\s*220px/);
  assert.match(compactGridRule, /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*240px\),\s*1fr\)\)/);
  assert.match(narrowGridRule, /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*240px\),\s*1fr\)\)/);
  assert.match(narrowArtRule, /aspect-ratio:\s*1\.5/);
  assert.match(theme, /\.app-shell\[data-page\] \.featured-art\s*\{[^}]*aspect-ratio:\s*1\.5/s);
  assert.match(theme, /\.app-shell\[data-page\] \.featured-grid\s*\{[^}]*repeat\(4, minmax\(0, 1fr\)\)/s);
  assert.match(home, /topDownloadProjects\.map/);
  assert.match(home, /className="featured-icon"/);
  assert.match(home, /className="featured-badge"/);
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
