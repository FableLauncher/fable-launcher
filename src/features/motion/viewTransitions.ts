// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { flushSync } from "react-dom";
import { isMotionReduced, type AnimationIntensity } from "./tokens.ts";

interface NativeViewTransition {
  finished: Promise<void>;
  skipTransition: () => void;
}

type ViewTransitionDocument = Omit<Document, "startViewTransition"> & {
  startViewTransition?: (update: () => void) => NativeViewTransition;
};

let activeViewTransition: NativeViewTransition | null = null;

export function shouldUseViewTransition({ supported, reducedMotion }: { supported: boolean; reducedMotion: boolean }): boolean {
  return supported && !reducedMotion;
}

function currentMotionIsReduced(): boolean {
  const root = document.documentElement;
  const intensity = root.dataset.animationIntensity;
  const animationIntensity: AnimationIntensity = intensity === "off" || intensity === "reduced" ? intensity : "full";
  return root.dataset.reducedMotion === "true" || isMotionReduced({
    systemReducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    animationIntensity,
  });
}

export function transitionView(update: () => void): void {
  const transitionDocument = document as ViewTransitionDocument;
  const startViewTransition = transitionDocument.startViewTransition;
  if (!shouldUseViewTransition({
    supported: typeof startViewTransition === "function",
    reducedMotion: currentMotionIsReduced(),
  })) {
    update();
    return;
  }
  if (!startViewTransition) {
    update();
    return;
  }

  activeViewTransition?.skipTransition();
  let updateApplied = false;
  try {
    const transition = startViewTransition.call(transitionDocument, () => {
      updateApplied = true;
      flushSync(update);
    });
    activeViewTransition = transition;
    void transition.finished.catch(() => undefined).finally(() => {
      if (activeViewTransition === transition) activeViewTransition = null;
    });
  } catch (error) {
    if (!updateApplied) update();
    console.warn("Page transition could not start; navigation continued without animation.", error);
  }
}