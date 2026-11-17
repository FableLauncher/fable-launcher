// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export const motionTokens = Object.freeze({
  duration: Object.freeze({
    instant: "var(--fable-motion-duration-instant)",
    fast: "var(--fable-motion-duration-fast)",
    normal: "var(--fable-motion-duration-normal)",
    slow: "var(--fable-motion-duration-slow)",
  }),
  transformDuration: Object.freeze({
    instant: "var(--fable-motion-transform-duration-instant)",
    fast: "var(--fable-motion-transform-duration-fast)",
    normal: "var(--fable-motion-transform-duration-normal)",
    slow: "var(--fable-motion-transform-duration-slow)",
  }),
  easing: Object.freeze({
    standard: "var(--fable-motion-easing-standard)",
    emphasized: "var(--fable-motion-easing-emphasized)",
  }),
  distance: Object.freeze({
    small: "var(--fable-motion-distance-small)",
    medium: "var(--fable-motion-distance-medium)",
    large: "var(--fable-motion-distance-large)",
  }),
  scale: Object.freeze({
    enter: "var(--fable-motion-scale-enter)",
    exit: "var(--fable-motion-scale-exit)",
  }),
});

export type MotionDuration = keyof typeof motionTokens.duration;
export type MotionEasing = keyof typeof motionTokens.easing;
export type MotionProperty = "opacity" | "transform";
export type AnimationIntensity = "full" | "reduced" | "off";

const fallbackDurationMs: Record<MotionDuration, number> = {
  instant: 80,
  fast: 120,
  normal: 180,
  slow: 260,
};

export function parseMotionDurationMs(value: string, fallbackMs: number): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s)\s*$/i.exec(value);
  if (!match) return fallbackMs;
  const duration = Number(match[1]) * (match[2].toLowerCase() === "s" ? 1000 : 1);
  return Number.isFinite(duration) && duration >= 0 ? duration : fallbackMs;
}

export function getMotionDurationMs(duration: MotionDuration): number {
  if (typeof document === "undefined" || typeof window === "undefined") return fallbackDurationMs[duration];
  const customProperty = `--fable-motion-duration-${duration}`;
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(customProperty);
  return parseMotionDurationMs(value, fallbackDurationMs[duration]);
}

export function isMotionReduced({
  systemReducedMotion,
  animationIntensity,
}: {
  systemReducedMotion: boolean;
  animationIntensity: AnimationIntensity;
}): boolean {
  return systemReducedMotion || animationIntensity !== "full";
}

export interface MotionTransitionOptions {
  duration?: MotionDuration;
  easing?: MotionEasing;
  properties?: readonly MotionProperty[];
}

export function createMotionTransition({
  duration = "normal",
  easing = "standard",
  properties = ["opacity", "transform"],
}: MotionTransitionOptions = {}): string {
  if (!motionTokens.duration[duration] || !motionTokens.easing[easing]) {
    throw new TypeError("Choose a supported motion duration and easing token.");
  }
  if (properties.some((property) => property !== "opacity" && property !== "transform")) {
    throw new TypeError("Only opacity and transform transitions are supported.");
  }

  return properties
    .map((property) => {
      const propertyDuration = property === "transform"
        ? motionTokens.transformDuration[duration]
        : motionTokens.duration[duration];
      return `${property} ${propertyDuration} ${motionTokens.easing[easing]}`;
    })
    .join(", ");
}