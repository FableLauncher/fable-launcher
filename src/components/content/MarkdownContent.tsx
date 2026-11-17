// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { openUrl } from "@tauri-apps/plugin-opener";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { contentMarkdownSanitizeSchema, transformContentMarkdownUrl } from "../../features/content/markdown";

interface MarkdownContentProps {
  content: string;
  className?: string;
}

const components: Components = {
  a({ href, children }) {
    const safeHref = href ? transformContentMarkdownUrl(href, "href") : "";
    return (
      <a
        href={safeHref || undefined}
        target={safeHref ? "_blank" : undefined}
        rel={safeHref ? "noopener noreferrer" : undefined}
        onClick={safeHref ? (event) => {
          event.preventDefault();
          void openUrl(safeHref).catch((error: unknown) => {
            console.error("Unable to open external Markdown link.", error);
          });
        } : undefined}
      >
        {children}
      </a>
    );
  },
  img({ src, alt, title }) {
    const safeSrc = src ? transformContentMarkdownUrl(src, "src") : "";
    return safeSrc
      ? <img src={safeSrc} alt={alt ?? ""} title={title} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
      : null;
  },
};

export function MarkdownContent({ content, className }: MarkdownContentProps) {
  if (!content.trim()) return null;
  return (
    <div className={["project-markdown", className].filter(Boolean).join(" ")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, contentMarkdownSanitizeSchema]]}
        urlTransform={transformContentMarkdownUrl}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
