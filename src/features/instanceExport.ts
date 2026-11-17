// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export interface ExportFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
  fileCount: number;
}

export interface ExportTreeNode extends ExportFileEntry {
  children: ExportTreeNode[];
}

export interface ExportSelectionStats {
  selectedFileCount: number;
  totalFileCount: number;
  selectedItemCount: number;
  totalItemCount: number;
  selectedBytes: number;
  checked: boolean;
  indeterminate: boolean;
}

export function buildExportTree(entries: ExportFileEntry[]): ExportTreeNode[] {
  const roots: ExportTreeNode[] = [];
  const nodes = new Map<string, ExportTreeNode>();
  const ordered = [...entries].sort((left, right) => {
    const depthOrder = left.path.split("/").length - right.path.split("/").length;
    return depthOrder || left.path.localeCompare(right.path, undefined, { numeric: true, sensitivity: "base" });
  });
  for (const entry of ordered) {
    const node: ExportTreeNode = { ...entry, children: [] };
    nodes.set(entry.path, node);
    const separator = entry.path.lastIndexOf("/");
    const parent = separator < 0 ? null : nodes.get(entry.path.slice(0, separator));
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

export function getExportSelectionStats(
  roots: ExportTreeNode[],
  selectedPaths: ReadonlySet<string>,
): Map<string, ExportSelectionStats> {
  const stats = new Map<string, ExportSelectionStats>();
  const visit = (node: ExportTreeNode): ExportSelectionStats => {
    const children = node.children.map(visit);
    const selectedFileCount = node.isDirectory
      ? children.reduce((total, child) => total + child.selectedFileCount, 0)
      : Number(selectedPaths.has(node.path));
    const totalFileCount = node.isDirectory
      ? children.reduce((total, child) => total + child.totalFileCount, 0)
      : 1;
    const selectedItemCount = node.isDirectory
      ? children.reduce((total, child) => total + child.selectedItemCount, 0)
        || Number(children.length === 0 && selectedPaths.has(node.path))
      : selectedPaths.has(node.path) ? 1 : 0;
    const totalItemCount = node.isDirectory
      ? children.reduce((total, child) => total + child.totalItemCount, 0) || 1
      : 1;
    const selectedBytes = node.isDirectory
      ? children.reduce((total, child) => total + child.selectedBytes, 0)
      : selectedPaths.has(node.path) ? node.sizeBytes : 0;
    const result = {
      selectedFileCount,
      totalFileCount,
      selectedItemCount,
      totalItemCount,
      selectedBytes,
      checked: selectedItemCount === totalItemCount,
      indeterminate: selectedItemCount > 0 && selectedItemCount < totalItemCount,
    };
    stats.set(node.path, result);
    return result;
  };
  roots.forEach(visit);
  return stats;
}

export function setExportNodeSelection(
  node: ExportTreeNode,
  selectedPaths: Set<string>,
  selected: boolean,
): Set<string> {
  const next = new Set(selectedPaths);
  const visit = (entry: ExportTreeNode) => {
    if (entry.isDirectory) entry.children.forEach(visit);
    else if (selected) next.add(entry.path);
    else next.delete(entry.path);
    if (entry.isDirectory && entry.children.length === 0) {
      if (selected) next.add(entry.path);
      else next.delete(entry.path);
    }
  };
  visit(node);
  return next;
}

export function estimateExportSize(
  entries: ExportFileEntry[],
  selectedPaths: ReadonlySet<string>,
  iconSize = 0,
): number {
  return entries.reduce(
    (total, entry) => total + (!entry.isDirectory && selectedPaths.has(entry.path) ? entry.sizeBytes : 0),
    iconSize,
  );
}

export function isValidPackVersion(version: string): boolean {
  const identifier = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
  const prerelease = `${identifier}(?:\\.${identifier})*`;
  const build = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
  return new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${prerelease})?(?:\\+${build})?$`).test(version);
}

export function validateExportPackName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a pack name.";
  if (trimmed.length > 64 || /[<>:"/\\|?*\u0000-\u001f]/.test(trimmed) || /[. ]$/.test(trimmed)) {
    return "Use a pack name without reserved filename characters.";
  }
  const deviceName = trimmed.split(".")[0].toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(deviceName)) {
    return "Choose a different pack name.";
  }
  return null;
}

export function safePackFileName(name: string, version: string): string {
  const safeName = name.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "");
  return `${safeName} v${version}.fablepack`;
}

export function formatExportSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "Unable to calculate";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** unitIndex;
  const precision = unitIndex === 0 || value >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: precision }).format(value)} ${units[unitIndex]}`;
}
