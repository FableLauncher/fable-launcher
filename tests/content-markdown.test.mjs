// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import {
  contentMarkdownSanitizeSchema,
  transformContentMarkdownUrl,
} from "../src/features/content/markdown.ts";

async function renderMarkdown(content) {
  const file = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(rehypeSanitize, contentMarkdownSanitizeSchema)
    .use(rehypeStringify)
    .process(content);
  return String(file);
}

test("Markdown formatting renders headings, paragraphs, emphasis, and escaped characters", async () => {
  const html = await renderMarkdown("# Heading\n\nA **bold** and *italic* paragraph with \\*literal stars\\*.");
  assert.match(html, /<h1>Heading<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /literal stars/);
  assert.doesNotMatch(html, /<em>literal stars<\/em>/);
});

test("lists, links, inline code, fenced code, blockquotes, and tables are supported", async () => {
  const html = await renderMarkdown([
    "- first",
    "  - nested",
    "1. second",
    "",
    "[docs](https://example.com/docs) and `inline()`",
    "",
    "```js",
    "const value = 1;",
    "```",
    "",
    "> quoted",
    "",
    "| Name | Value |",
    "| --- | ---: |",
    "| Pack | 2 |",
  ].join("\n"));

  assert.match(html, /<ul>/);
  assert.match(html, /<ol>/);
  assert.match(html, /nested/);
  assert.match(html, /href="https:\/\/example\.com\/docs"/);
  assert.match(html, /<code>inline\(\)<\/code>/);
  assert.match(html, /<pre><code class="language-js">/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /<table>/);
  assert.match(html, /<th>Name<\/th>/);
});

test("mixed HTML and Markdown retains supported markup and collapsible details", async () => {
  const html = await renderMarkdown([
    "Intro **text**.",
    "",
    "<details>",
    "<summary>历史版本</summary>",
    "",
    "### v2.0~2.2",
    "",
    "- 修复问题",
    "</details>",
    "",
    "After the details section.",
  ].join("\n"));

  assert.match(html, /<details>/);
  assert.match(html, /<summary>历史版本<\/summary>/);
  assert.match(html, /<h3>v2\.0~2\.2<\/h3>/);
  assert.match(html, /<li>修复问题<\/li>/);
  assert.match(html, /After the details section/);
});

test("the historical-version changelog format renders without exposing source tags", async () => {
  const changelog = [
    "## 更新日志",
    "",
    "<details>",
    "<summary>历史版本</summary>",
    "",
    "### v2.0~2.2",
    "",
    "新增 **新内容**。",
    "</details>",
  ].join("\n");
  const html = await renderMarkdown(changelog);

  assert.match(html, /<h2>更新日志<\/h2>/);
  assert.match(html, /<details>/);
  assert.match(html, /<summary>历史版本<\/summary>/);
  assert.match(html, /<h3>v2\.0~2\.2<\/h3>/);
  assert.match(html, /<strong>新内容<\/strong>/);
  assert.doesNotMatch(html, /&lt;details&gt;/);
  assert.doesNotMatch(html, /&lt;summary&gt;/);
});

test("empty and malformed or unsupported markup degrades to readable safe output", async () => {
  assert.equal(await renderMarkdown(""), "");
  const html = await renderMarkdown("<custom-note>Readable text</custom-note>\n\n**still formatted**");
  assert.match(html, /Readable text/);
  assert.match(html, /<strong>still formatted<\/strong>/);
  assert.doesNotMatch(html, /<custom-note/);
});

test("unsafe HTML, event handlers, embedded content, and dangerous URL schemes are removed", async () => {
  const html = await renderMarkdown([
    '<script>alert("x")</script>',
    '<iframe src="https://evil.example">embedded text</iframe>',
    '<img src="https://example.com/image.png" onerror="alert(1)" alt="safe image">',
    '<img src="javascript:alert(1)" alt="unsafe image">',
    '<a href="javascript:alert(1)" onclick="alert(2)">unsafe link</a>',
    '[unsafe markdown link](javascript:alert%281%29)',
  ].join("\n\n"));

  assert.doesNotMatch(html, /<script|<iframe|onerror|onclick|javascript:/i);
  assert.match(html, /safe image/);
  assert.match(html, /unsafe link/);
  assert.doesNotMatch(html, /embedded text/);
});

test("Markdown images and links accept only safe absolute URLs", () => {
  assert.equal(transformContentMarkdownUrl("https://example.com/a.png", "src"), "https://example.com/a.png");
  assert.equal(transformContentMarkdownUrl("http://example.com/a.png", "src"), "");
  assert.equal(transformContentMarkdownUrl("https://example.com/docs", "href"), "https://example.com/docs");
  assert.equal(transformContentMarkdownUrl("mailto:help@example.com", "href"), "mailto:help@example.com");
  assert.equal(transformContentMarkdownUrl("javascript:alert(1)", "href"), "");
  assert.equal(transformContentMarkdownUrl("data:text/html,hi", "src"), "");
  assert.equal(transformContentMarkdownUrl("//example.com/path", "href"), "");
});

test("the shared renderer pipeline works consistently for every supported Modrinth project type", async () => {
  for (const type of ["modpack", "mod", "resourcepack", "shader", "datapack"]) {
    const html = await renderMarkdown(`### ${type}\n\nShared **overview**.`);
    assert.match(html, new RegExp(`<h3>${type}<\\/h3>`));
    assert.match(html, /<strong>overview<\/strong>/);
  }
});
