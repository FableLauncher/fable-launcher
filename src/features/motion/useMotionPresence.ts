// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, useRef, useState } from "react";
import { getMotionDurationMs, type MotionDuration } from "./tokens.ts";

export type MotionPresencePhase = "entering" | "entered" | "exiting" | "exited";

export interface MotionPresenceState {
  isPresent: boolean;
  isInert: boolean;
  phase: MotionPresencePhase;
}

export function useMotionPresence(open: boolean, duration: MotionDuration = "normal"): MotionPresenceState {
  const [presence, setPresence] = useState<Omit<MotionPresenceState, "isInert">>(() => ({
    isPresent: open,
    phase: open ? "entering" as const : "exited" as const,
  }));
  const transitionId = useRef(0);

  useLayoutEffect(() => {
    const currentTransitionId = ++transitionId.current;
    let frameId: number | null = null;
    let timeoutId: number | null = null;

    if (open) {
      setPresence({ isPresent: true, phase: "entering" });
      frameId = window.requestAnimationFrame(() => {
        if (transitionId.current === currentTransitionId) {
          setPresence({ isPresent: true, phase: "entered" });
        }
      });
    } else if (presence.isPresent) {
      setPresence({ isPresent: true, phase: "exiting" });
      const durationMs = getMotionDurationMs(duration);
      timeoutId = window.setTimeout(() => {
        if (transitionId.current === currentTransitionId) {
          setPresence({ isPresent: false, phase: "exited" });
        }
      }, durationMs === 0 ? 0 : durationMs + 34);
    }

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [duration, open, presence.isPresent]);

  return {
    ...presence,
    isInert: !open || presence.phase === "exiting",
  };
}