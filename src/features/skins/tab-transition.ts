// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { AnimationIntensity } from "../motion/tokens.ts";
import { SKIN_TABS } from "./model.ts";

export type SkinTabId = (typeof SKIN_TABS)[number]["id"];

export interface SkinTabTransitionState {
  targetTab: SkinTabId | null;
  transitionId: number;
  minimumDurationElapsed: boolean;
  dataReady: boolean;
  previewReady: boolean;
}

export type SkinTabTransitionAction =
  | { type: "begin"; tab: SkinTabId; transitionId: number }
  | { type: "dataReady" | "previewPending" | "previewReady" | "durationElapsed"; transitionId: number };

export const initialSkinTabTransitionState: SkinTabTransitionState = {
  targetTab: null,
  transitionId: 0,
  minimumDurationElapsed: false,
  dataReady: false,
  previewReady: false,
};

export function reduceSkinTabTransition(
  state: SkinTabTransitionState,
  action: SkinTabTransitionAction,
): SkinTabTransitionState {
  if (action.type === "begin") {
    if (action.transitionId <= state.transitionId) return state;
    return {
      targetTab: action.tab,
      transitionId: action.transitionId,
      minimumDurationElapsed: false,
      dataReady: false,
      previewReady: false,
    };
  }

  if (action.transitionId !== state.transitionId || state.targetTab === null) return state;
  if (action.type === "durationElapsed") {
    return state.minimumDurationElapsed ? state : { ...state, minimumDurationElapsed: true };
  }
  if (action.type === "dataReady") {
    return state.dataReady ? state : { ...state, dataReady: true };
  }
  if (action.type === "previewPending") {
    return state.previewReady ? { ...state, previewReady: false } : state;
  }
  return state.previewReady ? state : { ...state, previewReady: true };
}

export function isSkinTabTransitionComplete(state: SkinTabTransitionState): boolean {
  return state.targetTab !== null
    && state.minimumDurationElapsed
    && state.dataReady
    && state.previewReady;
}

export function getSkinTabTransitionDurationMs({
  reducedMotion,
  systemReducedMotion,
  animationIntensity,
  spinnerDurationMs,
}: {
  reducedMotion: boolean;
  systemReducedMotion: boolean;
  animationIntensity: AnimationIntensity;
  spinnerDurationMs: number;
}): number {
  return reducedMotion || systemReducedMotion || animationIntensity !== "full"
    ? 0
    : spinnerDurationMs;
}
