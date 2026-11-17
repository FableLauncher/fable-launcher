// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export interface ContainedIconRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function getContainedIconRect(
  sourceWidth: number,
  sourceHeight: number,
  targetSize: number,
): ContainedIconRect | null {
  if (
    !Number.isFinite(sourceWidth)
    || !Number.isFinite(sourceHeight)
    || !Number.isFinite(targetSize)
    || sourceWidth <= 0
    || sourceHeight <= 0
    || targetSize <= 0
  ) {
    return null;
  }

  const scale = Math.min(targetSize / sourceWidth, targetSize / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    x: (targetSize - width) / 2,
    y: (targetSize - height) / 2,
    width,
    height,
  };
}