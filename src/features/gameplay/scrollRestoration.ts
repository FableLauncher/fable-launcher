// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

const userInteractionEvents = ["wheel", "pointerdown", "touchstart", "keydown"] as const;

export function restoreMainScrollPosition(container: HTMLElement, savedPosition: number): () => void {
  const position = Number.isFinite(savedPosition) ? Math.max(0, savedPosition) : 0;
  if (position === 0) {
    container.scrollTop = 0;
    return () => {};
  }

  const content = container.firstElementChild;
  if (!content || typeof ResizeObserver === "undefined") {
    container.scrollTop = position;
    return () => {};
  }

  let active = true;
  let observer: ResizeObserver | null = null;
  const finish = () => {
    if (!active) return;
    active = false;
    observer?.disconnect();
    for (const event of userInteractionEvents) {
      container.removeEventListener(event, onUserInteraction);
    }
  };
  const onUserInteraction: EventListener = () => finish();
  const restore = () => {
    if (!active) return;
    container.scrollTop = position;
    if (Math.abs(container.scrollTop - position) < 1) finish();
  };

  for (const event of userInteractionEvents) {
    container.addEventListener(event, onUserInteraction, { passive: true });
  }
  observer = new ResizeObserver(restore);
  restore();
  if (active) observer.observe(content);
  return finish;
}
