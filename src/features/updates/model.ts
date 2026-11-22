// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type LauncherUpdateState =
  | { status: "disabled" }
  | { status: "checking" }
  | { status: "upToDate" }
  | { status: "available"; version: string }
  | { status: "downloading"; version: string; downloadedBytes: number; totalBytes: number | null }
  | { status: "installing"; version: string }
  | { status: "handoff"; version: string }
  | { status: "warning"; message: string };

export function shouldBlockLauncherStartupForInnoUpdate(update: { status: string; errorCode: string | null }) {
  return update.status === "failed" && update.errorCode !== "releaseCheckFailed";
}

export function formatDownloadSize(bytes: number): string {
  const safeBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (safeBytes >= 1_000_000_000) return `${(safeBytes / 1_000_000_000).toFixed(1)} GB`;
  return `${(safeBytes / 1_000_000).toFixed(1)} MB`;
}

export function formatDownloadProgress(downloadedBytes: number, totalBytes: number | null): string {
  const downloaded = formatDownloadSize(downloadedBytes);
  return totalBytes === null
    ? `${downloaded} downloaded`
    : `${downloaded} / ${formatDownloadSize(totalBytes)}`;
}

export function compareVersions(left: string, right: string): number | null {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
    if (!match) return null;
    const coreNumbers = [match[1], match[2], match[3]];
    const prerelease = match[4]?.split(".") ?? [];
    if (
      coreNumbers.some((part) => part.length > 1 && part.startsWith("0"))
      || prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))
    ) return null;
    return {
      numbers: coreNumbers,
      prerelease,
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < a.numbers.length; index += 1) {
    const leftNumber = a.numbers[index].replace(/^0+(?=\d)/, "");
    const rightNumber = b.numbers[index].replace(/^0+(?=\d)/, "");
    if (leftNumber.length !== rightNumber.length) return leftNumber.length > rightNumber.length ? 1 : -1;
    if (leftNumber !== rightNumber) return leftNumber > rightNumber ? 1 : -1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length > 0) return 1;
  if (a.prerelease.length > 0 && b.prerelease.length === 0) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftIsNumber = /^\d+$/.test(leftPart);
    const rightIsNumber = /^\d+$/.test(rightPart);
    if (leftIsNumber && rightIsNumber) {
      if (leftPart.length !== rightPart.length) return leftPart.length > rightPart.length ? 1 : -1;
      return leftPart > rightPart ? 1 : -1;
    }
    if (leftIsNumber) return -1;
    if (rightIsNumber) return 1;
    return leftPart > rightPart ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(current: string, candidate: string) {
  return compareVersions(candidate, current) === 1;
}
