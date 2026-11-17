// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { Account } from "../../types/instance";
import { isUsableAccount } from "../accounts/validation.ts";
import type { SkinLibrary } from "./model.ts";

export type SkinApplicationPhase = "idle" | "applying" | "applied" | "failed";
export type SkinApplicationMode = "offline" | "microsoft" | "unavailable";

export function getSkinApplicationMode(account: Account | null, isDesktop: boolean): SkinApplicationMode {
  if (!isDesktop || !isUsableAccount(account)) return "unavailable";
  if (account.accountType === "offline") return "offline";
  return "microsoft";
}

export function isOfflineSkinConfirmed(
  library: SkinLibrary,
  skinId: string | null,
  defaultSkinId: string | null,
): boolean {
  if (skinId !== null && defaultSkinId === null) {
    return library.activeOfflineSkinId === skinId
      && !library.activeOfflineDefaultSkinId
      && library.selectedSkinId === skinId
      && !library.selectedDefaultSkinId;
  }
  if (defaultSkinId !== null && skinId === null) {
    return library.activeOfflineDefaultSkinId === defaultSkinId
      && !library.activeOfflineSkinId
      && library.selectedDefaultSkinId === defaultSkinId
      && !library.selectedSkinId;
  }
  return false;
}

export interface SkinApplicationState {
  selectionKey: string | null;
  phase: SkinApplicationPhase;
  appliedSkinId: string | null;
  error: string | null;
}

export type SkinApplicationAction =
  | { type: "select"; selectionKey: string | null }
  | { type: "start"; selectionKey: string }
  | { type: "success"; selectionKey: string; skinId: string }
  | { type: "failure"; selectionKey: string; error: string };

export const initialSkinApplicationState: SkinApplicationState = {
  selectionKey: null,
  phase: "idle",
  appliedSkinId: null,
  error: null,
};

export function reduceSkinApplicationState(
  state: SkinApplicationState,
  action: SkinApplicationAction,
): SkinApplicationState {
  if (action.type === "select") {
    return action.selectionKey === state.selectionKey
      ? state
      : { ...initialSkinApplicationState, selectionKey: action.selectionKey };
  }
  if (action.selectionKey !== state.selectionKey) return state;
  if (action.type === "start") {
    return state.phase === "applying"
      ? state
      : { ...state, phase: "applying", appliedSkinId: null, error: null };
  }
  if (state.phase !== "applying") return state;
  return action.type === "success"
    ? { ...state, phase: "applied", appliedSkinId: action.skinId, error: null }
    : { ...state, phase: "failed", appliedSkinId: null, error: action.error };
}