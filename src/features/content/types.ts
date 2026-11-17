// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type ContentProjectType = "modpack" | "mod" | "resourcepack" | "shader" | "datapack" | "world";
export type ContentProviderId = "modrinth" | "curseforge";

export interface ContentSearchFilters {
  query: string;
  projectType: ContentProjectType;
  gameVersion?: string;
  loader?: string;
  category?: string;
  environment?: "any" | "client" | "server" | "both";
  sort: "relevance" | "downloads" | "followers" | "updated" | "created";
  limit?: number;
  offset?: number;
}

export interface ContentProjectSearchPage {
  projects: ContentProject[];
  totalHits: number;
}

export interface ContentGalleryImage {
  url: string;
  title: string | null;
  description: string | null;
  featured: boolean;
}

export interface ContentCategory {
  name: string;
  projectTypes: ContentProjectType[];
  header: string;
}

export interface ContentDependency {
  projectId: string | null;
  versionId: string | null;
  type: string;
}

export interface ContentProject {
  id: string;
  provider: ContentProviderId;
  slug: string;
  type: ContentProjectType;
  title: string;
  description: string;
  author: string;
  downloads: number | null;
  followers: number | null;
  iconUrl: string | null;
  gallery?: ContentGalleryImage[];
  body: string | null;
  categories: string[];
  gameVersions: string[];
  loaders: string[];
  clientSide: string | null;
  serverSide: string | null;
  pageUrl: string;
  publishedAt: string;
  updatedAt: string;
}

export interface ContentFile {
  filename: string;
  url: string;
  primary: boolean;
  size: number;
  sha1: string | null;
}

export interface ContentVersion {
  id: string;
  projectId: string | null;
  name: string;
  versionNumber: string;
  gameVersions: string[];
  loaders: string[];
  files: ContentFile[];
  versionType: "release" | "beta" | "alpha" | string;
  changelog: string | null;
  dependencies: ContentDependency[];
  publishedAt: string;
}

export interface ContentProvider {
  readonly id: ContentProviderId;
  readonly name: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  searchProjects(filters: ContentSearchFilters, signal?: AbortSignal): Promise<ContentProjectSearchPage>;
  getProject(projectId: string, signal?: AbortSignal): Promise<ContentProject>;
  getVersion(versionId: string, signal?: AbortSignal): Promise<ContentVersion>;
  getVersions(projectId: string, signal?: AbortSignal): Promise<ContentVersion[]>;
  getProjectGallery(projectId: string, signal?: AbortSignal): Promise<ContentGalleryImage[]>;
  getProjectCategories(projectType: ContentProjectType, signal?: AbortSignal): Promise<ContentCategory[]>;
}