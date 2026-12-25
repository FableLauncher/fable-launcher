// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { SkinTab, SkinView } from "./model";
import type { MosaicarySkin, MosaicarySort } from "./mosaicary";

export interface MosaicaryBrowseSessionState {
  query: string;
  searchMode: "skins" | "player";
  sort: MosaicarySort;
  selectedTags: string[];
  page: number;
  scrollTop: number;
  selectedSkin: MosaicarySkin | null;
  canHibernate: boolean;
}

export interface SkinsSessionState {
  tab: SkinTab;
  view: SkinView;
  query: string;
  savedExpanded: boolean;
  defaultsExpanded: boolean;
  canHibernate: boolean;
  browse?: MosaicaryBrowseSessionState;
}

export function retainMosaicaryBrowseSessionState(
  current: MosaicaryBrowseSessionState,
  next: MosaicaryBrowseSessionState,
): MosaicaryBrowseSessionState {
  if (
    current.query === next.query
    && current.searchMode === next.searchMode
    && current.sort === next.sort
    && current.page === next.page
    && current.scrollTop === next.scrollTop
    && current.canHibernate === next.canHibernate
    && current.selectedTags.length === next.selectedTags.length
    && current.selectedTags.every((tag, index) => tag === next.selectedTags[index])
    && JSON.stringify(current.selectedSkin) === JSON.stringify(next.selectedSkin)
  ) {
    return current;
  }
  return next;
}

export function retainSkinsSessionState(
  current: SkinsSessionState | null,
  next: SkinsSessionState,
): SkinsSessionState {
  const currentBrowse = current?.browse;
  const nextBrowse = next.browse;
  const browseEqual = currentBrowse === nextBrowse || (
    currentBrowse !== undefined
    && nextBrowse !== undefined
    && retainMosaicaryBrowseSessionState(currentBrowse, nextBrowse) === currentBrowse
  );
  if (
    current
    && current.tab === next.tab
    && current.view === next.view
    && current.query === next.query
    && current.savedExpanded === next.savedExpanded
    && current.defaultsExpanded === next.defaultsExpanded
    && current.canHibernate === next.canHibernate
    && browseEqual
  ) {
    return current;
  }
  return next;
}
