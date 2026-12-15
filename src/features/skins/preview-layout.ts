// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export const APPROVED_PREVIEW_REFERENCE_ZOOM = 0.86;
export const PREVIEW_FIELD_OF_VIEW = 42;
export const APPROVED_PREVIEW_REFERENCE_CANVAS_TO_PANEL_RATIO = 706 / 823;

export function getSkinPreviewZoom(panelHeight: number, canvasHeight: number): number {
  const fieldOfViewTangent = Math.tan((PREVIEW_FIELD_OF_VIEW * Math.PI) / 360);
  const referenceCanvasHeight = Math.max(1, panelHeight) * APPROVED_PREVIEW_REFERENCE_CANVAS_TO_PANEL_RATIO;
  const referenceDistance = 4.5 + 16.5 / fieldOfViewTangent / APPROVED_PREVIEW_REFERENCE_ZOOM;
  const targetDistance = referenceDistance * Math.max(1, canvasHeight) / referenceCanvasHeight;
  return 16.5 / (fieldOfViewTangent * (targetDistance - 4.5));
}
