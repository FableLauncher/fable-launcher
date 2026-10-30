import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { contentProviders } from "../src/features/content/providers.ts";
import { sortLatestUpdatedProjects } from "../src/features/content/latestUpdated.ts";
import { getSearchResultsHeading } from "../src/features/content/search.ts";

function project(id, updatedAt, overrides = {}) {
  return {
    id,
    provider: "modrinth",
    slug: id,
    type: "mod",
    title: `Project ${id}`,
    description: "A project description.",
    author: "Author",
    downloads: 100,
    followers: 10,
    iconUrl: null,
    body: null,
    categories: [],
    gameVersions: [],
    loaders: [],
    clientSide: null,
    serverSide: null,
    pageUrl: `https://modrinth.com/mod/${id}`,
    publishedAt: "2025-01-01T00:00:00Z",
    updatedAt,
    ...overrides,
  };
}

test("latest updated projects sort by actual modification timestamp and return at most five", () => {
  const projects = Array.from({ length: 10 }, (_, index) =>
    project(`project-${index}`, `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00Z`));
  const latest = sortLatestUpdatedProjects(projects);

  assert.equal(latest.length, 5);
  assert.equal(latest[0].id, "project-9");
  assert.equal(latest[4].id, "project-5");
});

test("latest updated filtering deduplicates projects and rejects invalid metadata", () => {
  const projects = [
    project("dup", "2026-01-01T00:00:00Z"),
    project("dup", "2026-01-02T00:00:00Z"),
    project("bad-date", "not-a-date"),
    project("empty-title", "2026-01-05T00:00:00Z", { title: "" }),
    project("empty-description", "2026-01-06T00:00:00Z", { description: " " }),
    project("foreign", "2026-01-07T00:00:00Z", { provider: "curseforge" }),
  ];
  const latest = sortLatestUpdatedProjects(projects);
  assert.deepEqual(latest.map(({ id }) => id), ["dup"]);
});

test("Modrinth supports the updated sort index and carries date_modified into the project model", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl;
  globalThis.fetch = async (input) => {
    requestUrl = new URL(input);
    return new Response(JSON.stringify({
      hits: [{
        project_id: "recent",
        slug: "recent",
        project_type: "mod",
        title: "Recent",
        description: "Recently changed.",
        downloads: 20,
        date_created: "2020-01-01T00:00:00Z",
        date_modified: "2026-10-20T11:00:00Z",
      }],
      total_hits: 1,
    }), { status: 200 });
  };
  try {
    const result = await contentProviders.modrinth.searchProjects({
      query: "",
      projectType: "mod",
      gameVersion: "1.21.1",
      sort: "updated",
      limit: 32,
      offset: 0,
    });
    assert.equal(requestUrl.searchParams.get("index"), "updated");
    assert.deepEqual(JSON.parse(requestUrl.searchParams.get("facets")), [
      ["project_type:mod"],
      ["versions:1.21.1"],
    ]);
    assert.equal(result.projects[0].updatedAt, "2026-10-20T11:00:00Z");
    assert.notEqual(result.projects[0].updatedAt, result.projects[0].publishedAt);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Discover uses a responsive four-column-capable grid and preserves list-mode layout", () => {
  const stylesheet = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
  assert.match(stylesheet, /\.app-shell\[data-page="browse"\] \.browse-grid:not\(\.list\)\s*\{\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(stylesheet, /\.app-shell\[data-page="browse"\] \.browse-latest-grid:not\(\.list\)\s*\{\s*grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(stylesheet, /@media \(min-width: 901px\) and \(max-width: 1120px\)[\s\S]*?\.app-shell\[data-page="browse"\] \.browse-grid:not\(\.list\)[\s\S]*?repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(stylesheet, /@media \(max-width: 900px\)[\s\S]*?\.app-shell\[data-page="browse"\] \.browse-grid:not\(\.list\)[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(stylesheet, /@media \(max-width: 620px\)[\s\S]*?\.app-shell\[data-page="browse"\] \.browse-grid:not\(\.list\)[\s\S]*?minmax\(0,\s*1fr\)/);
  assert.match(stylesheet, /\.browse-grid\.list\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test("normal results headings match every supported selected sort", () => {
  assert.deepEqual(
    ["downloads", "updated", "created", "followers", "relevance"].map(getSearchResultsHeading),
    [
      "Showing Top Downloads",
      "Showing Recently Updated",
      "Showing Newest Projects",
      "Showing Most Followed",
      "Showing Best Matches",
    ],
  );
});

test("the results toolbar follows filters and precedes Latest Updated and normal results", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  const filtersPosition = browseSource.indexOf('className="browse-filters"');
  const toolbarPosition = browseSource.indexOf('className="browse-results-toolbar"');
  const latestPosition = browseSource.indexOf('className="browse-latest-updated"');
  const headingPosition = browseSource.indexOf('className="browse-results-heading"', latestPosition);
  const normalGridPosition = browseSource.indexOf('className={`browse-grid ${view === "list"', headingPosition);

  assert.ok(filtersPosition >= 0);
  assert.ok(toolbarPosition > filtersPosition);
  assert.ok(latestPosition > toolbarPosition);
  assert.match(browseSource, /\{!searchValue\.trim\(\) \? <section className="browse-latest-updated"/);
  assert.ok(headingPosition > latestPosition);
  assert.ok(normalGridPosition > headingPosition);
  assert.match(browseSource, /searchState\.totalHits\.toLocaleString\(\)/);
  assert.match(browseSource, /getSearchResultsHeading\(sort\)/);
  assert.match(browseSource, /renderProjectCards\(latestUpdatedProjects\)/);
  assert.match(browseSource, /renderProjectCards\(searchState\.projects\)/);
});

test("Discover defaults to list view and uses that state for both result sections", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");

  assert.match(browseSource, /useState<"grid" \| "list">\("list"\)/);
  assert.match(browseSource, /browse-latest-grid \$\{view === "list" \? "list" : ""\}/);
  assert.match(browseSource, /browse-grid \$\{view === "list" \? "list" : ""\}/);
  assert.match(browseSource, /onClick=\{\(\) => setView\("grid"\)\}/);
  assert.match(browseSource, /onClick=\{\(\) => setView\("list"\)\}/);
});

test("results toolbar stays available when the selected project type has no searchable results", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  const toolbarBlock = browseSource.slice(
    browseSource.indexOf('className="browse-results-toolbar"'),
    browseSource.indexOf('className="browse-latest-updated"'),
  );

  assert.match(toolbarBlock, /projectTypeAvailable \? searchState\.totalHits\.toLocaleString\(\) : "0"/);
  assert.match(toolbarBlock, /aria-label="Browse result layout"/);
  assert.doesNotMatch(toolbarBlock, /\{projectTypeAvailable \? \(/);
});

test("Latest Updated, heading, and normal results remain in the requested order", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  const latestPosition = browseSource.indexOf('className="browse-latest-updated"');
  const headingPosition = browseSource.indexOf('className="browse-results-heading"', latestPosition);
  const normalGridPosition = browseSource.indexOf('className={`browse-grid ${view === "list"', headingPosition);

  assert.ok(latestPosition >= 0);
  assert.ok(headingPosition > latestPosition);
  assert.ok(normalGridPosition > headingPosition);
  assert.match(browseSource, /getSearchResultsHeading\(sort\)/);
  assert.match(browseSource, /renderProjectCards\(searchState\.projects\)/);
});

test("Latest Updated appears only on the unsearched landing page, including whitespace-only queries", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  assert.match(browseSource, /\{!searchValue\.trim\(\) \? <section className="browse-latest-updated"[\s\S]*?<\/section> : null\}/);
  assert.match(browseSource, /if \(!provider\.available \|\| searchValue\.trim\(\)\.length > 0 \|\| projectType === "world"/);
  assert.match(browseSource, /query: ""/);
  assert.doesNotMatch(browseSource, /query: searchValue\.trim\(\),[\s\S]*?sort: "updated"/);
});

test("active searches render the existing loading, error, empty, result, and pagination states outside Latest Updated", () => {
  const browseSource = readFileSync(new URL("../src/pages/Browse.tsx", import.meta.url), "utf8");
  const latestStart = browseSource.indexOf('className="browse-latest-updated"');
  const latestEnd = browseSource.indexOf("</section> : null}", latestStart);
  const activeResults = browseSource.slice(latestEnd);

  assert.ok(latestStart >= 0);
  assert.ok(latestEnd > latestStart);
  assert.match(activeResults, /searchState\.isSearching \? <div className="browse-search-status"/);
  assert.match(activeResults, /searchState\.error && projectTypeAvailable/);
  assert.match(activeResults, /searchState\.needsLongerQuery/);
  assert.match(activeResults, /searchState\.projects\.length === 0/);
  assert.match(activeResults, /renderProjectCards\(searchState\.projects\)/);
  assert.match(activeResults, /className="browse-pagination"/);
  assert.match(browseSource, /const projectType = browseCategoryToProjectType\[category\]/);
  assert.match(browseSource, /onClick=\{\(\) => \{ setCategory\(tab\)/);
});
