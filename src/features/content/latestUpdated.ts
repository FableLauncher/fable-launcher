// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ContentProject } from "./types";

export function sortLatestUpdatedProjects(projects: ContentProject[], limit = 5): ContentProject[] {
  const distinctProjects = new Map<string, ContentProject>();
  for (const project of projects) {
    if (project.provider !== "modrinth" || !project.id.trim() || !project.title.trim()
      || !project.description.trim() || !Number.isFinite(Date.parse(project.updatedAt))) continue;
    const key = `${project.provider}:${project.id}`;
    if (!distinctProjects.has(key)) distinctProjects.set(key, project);
  }
  return [...distinctProjects.values()]
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .slice(0, Math.max(0, limit));
}
