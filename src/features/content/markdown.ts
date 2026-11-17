// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";

const allowedTags = [
  "a", "b", "blockquote", "br", "code", "dd", "del", "details", "div", "dl", "dt",
  "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "input", "kbd",
  "li", "ol", "p", "pre", "q", "s", "section", "strong", "sub", "summary", "sup",
  "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
];

export const contentMarkdownSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: allowedTags,
  attributes: {
    a: ["href", "title", "ariaLabel"],
    code: [["className", /^language-[\w-]+$/]],
    details: ["open"],
    img: ["src", "alt", "title", "width", "height"],
    input: [["disabled", true], ["type", "checkbox"]],
    li: [["className", "task-list-item"]],
    ol: ["start", ["className", "contains-task-list"]],
    summary: ["ariaLabel"],
    table: ["ariaLabel"],
    td: ["align", "colSpan", "rowSpan"],
    th: ["align", "colSpan", "rowSpan", "scope"],
    ul: [["className", "contains-task-list"]],
    "*": ["title", "lang", "dir"],
  },
  protocols: {
    href: ["http", "https", "mailto"],
    src: ["https"],
  },
  strip: ["embed", "iframe", "object", "script", "style", "svg"],
};

export function transformContentMarkdownUrl(value: string, key: string): string {
  try {
    const parsed = new URL(value);
    if (key === "src") return parsed.protocol === "https:" ? parsed.href : "";
    if (key === "href" && ["http:", "https:", "mailto:"].includes(parsed.protocol)) return parsed.href;
  } catch {
    return "";
  }
  return "";
}
