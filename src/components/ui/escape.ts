// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export function claimEscapeKeydown(event: KeyboardEvent): boolean {
  if (event.key !== "Escape") return false;

  const shouldDismiss = !event.defaultPrevented && !event.repeat;
  event.preventDefault();
  event.stopImmediatePropagation();
  return shouldDismiss;
}

export function restoreFocus(element: HTMLElement | null): void {
  if (!element?.isConnected || element.matches(":disabled")) return;
  element.focus({ preventScroll: true });
}
