// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { Instance, InstanceOrganization, LibraryGroup } from "../../types/instance";

export type LibraryGroupSelection = "all" | "no-group" | string;
export type LibrarySortField = "name" | "lastPlayed" | "createdAt" | "minecraftVersion" | "loader";
export type LibrarySortDirection = "asc" | "desc";
export type LibraryStatusFilter = "installed" | "not-installed";

export interface LibraryFilters {
  loader: Instance["loader"] | null;
  minecraftVersion: string | null;
  status: LibraryStatusFilter | null;
}

export const EMPTY_LIBRARY_FILTERS: LibraryFilters = {
  loader: null,
  minecraftVersion: null,
  status: null,
};

export function withoutInstanceOrganization(
  organization: Record<string, InstanceOrganization>,
  instanceId: string,
): Record<string, InstanceOrganization> {
  return Object.fromEntries(
    Object.entries(organization).filter(([id]) => id !== instanceId),
  );
}

export function withoutInstance(instances: Instance[], instanceId: string): Instance[] {
  return instances.filter((instance) => instance.id !== instanceId);
}

export function preserveNewerInstanceOrganization(
  saved: Record<string, InstanceOrganization>,
  current: Record<string, InstanceOrganization>,
  startingVersions: Map<string, number>,
  latestVersions: Map<string, number>,
): Record<string, InstanceOrganization> {
  const next = { ...saved };
  for (const [instanceId, version] of latestVersions) {
    if (version === startingVersions.get(instanceId)) continue;
    const latest = current[instanceId];
    if (latest) next[instanceId] = latest;
    else delete next[instanceId];
  }
  return next;
}

export function availableLibraryLoaders(instances: Instance[]) {
  return [...new Set(instances.map((instance) => instance.loader))].sort((left, right) => left.localeCompare(right));
}

export function availableLibraryVersions(instances: Instance[]) {
  return [...new Set(instances.map((instance) => instance.minecraftVersion))]
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
}

export function filterAndSortInstances(
  instances: Instance[],
  query: string,
  selectedGroup: LibraryGroupSelection,
  filters: LibraryFilters,
  sortField: LibrarySortField,
  direction: LibrarySortDirection,
  groups: LibraryGroup[],
  organization: Record<string, InstanceOrganization>,
) {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const validGroupIds = new Set(groups.map((group) => group.id));
  const filtered = instances.filter((instance) => {
    const metadata = organization[instance.id];
    const groupIds = metadata?.groupIds ?? (metadata?.groupId ? [metadata.groupId] : []);
    const memberships = groupIds.filter((groupId) => validGroupIds.has(groupId));
    if (normalizedQuery && !`${instance.name} ${instance.minecraftVersion} ${instance.loader} ${instance.loaderVersion ?? ""}`.toLocaleLowerCase().includes(normalizedQuery)) return false;
    if (selectedGroup === "no-group" && memberships.length > 0) return false;
    if (selectedGroup !== "all" && selectedGroup !== "no-group" && !memberships.includes(selectedGroup)) return false;
    if (filters.loader && instance.loader !== filters.loader) return false;
    if (filters.minecraftVersion && instance.minecraftVersion !== filters.minecraftVersion) return false;
    if (filters.status === "installed" && instance.status !== "ready") return false;
    if (filters.status === "not-installed" && instance.status === "ready") return false;
    return true;
  });

  return filtered.sort((left, right) => {
    const pinDifference = Number(Boolean(organization[right.id]?.pinned)) - Number(Boolean(organization[left.id]?.pinned));
    if (pinDifference !== 0) return pinDifference;
    const leftValue = sortField === "name" ? left.name
      : sortField === "lastPlayed" ? left.lastPlayed ?? 0
        : sortField === "createdAt" ? left.createdAt
          : sortField === "minecraftVersion" ? left.minecraftVersion
            : left.loader;
    const rightValue = sortField === "name" ? right.name
      : sortField === "lastPlayed" ? right.lastPlayed ?? 0
        : sortField === "createdAt" ? right.createdAt
          : sortField === "minecraftVersion" ? right.minecraftVersion
            : right.loader;
    const comparison = typeof leftValue === "number" && typeof rightValue === "number"
      ? leftValue - rightValue
      : String(leftValue).localeCompare(String(rightValue), undefined, { numeric: true, sensitivity: "base" });
    return direction === "asc" ? comparison : -comparison;
  });
}