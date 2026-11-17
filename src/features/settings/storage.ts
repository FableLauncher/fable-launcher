// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { StorageInstance } from "../../types/instance";

export type StorageSortField = "name" | "size";
export type StorageSortDirection = "asc" | "desc";

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "Unable to calculate";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** unitIndex;
  const precision = value >= 100 || unitIndex === 0 ? 0 : 1;
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: precision }).format(value)} ${units[unitIndex]}`;
}

export function sortStorageInstances(
  instances: StorageInstance[],
  field: StorageSortField,
  direction: StorageSortDirection,
): StorageInstance[] {
  return [...instances].sort((left, right) => {
    if (field === "size") {
      if (left.sizeBytes === null) return right.sizeBytes === null ? left.name.localeCompare(right.name) : 1;
      if (right.sizeBytes === null) return -1;
      const sizeOrder = left.sizeBytes < right.sizeBytes ? -1 : left.sizeBytes > right.sizeBytes ? 1 : 0;
      return (direction === "asc" ? sizeOrder : -sizeOrder) || left.name.localeCompare(right.name);
    }
    return (direction === "asc" ? 1 : -1) * left.name.localeCompare(right.name);
  });
}
