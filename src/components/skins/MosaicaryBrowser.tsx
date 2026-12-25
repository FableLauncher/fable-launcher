// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Check, Clock3, ExternalLink, Flame, Search, UserRound, X } from "lucide-react";
import type { Account } from "../../types/instance";
import type { MinecraftSkinLookup, MinecraftSkinPreview, SkinEntry, SkinFilePreview, SkinModel } from "../../features/skins/model";
import { parseMinecraftRateLimitError, type MicrosoftApplicationCooldownSnapshot, type ObserveMicrosoftRateLimit } from "../../features/skins/application-cooldown";
import { validateMinecraftUsername } from "../../features/skins/model";
import { getSkinApplicationMode, initialSkinApplicationState, reduceSkinApplicationState } from "../../features/skins/application-state";
import type { MosaicaryBrowseSessionState } from "../../features/skins/session-state";
import {
  buildMosaicarySkinsUrl,
  filterMosaicaryByPublishedDate,
  MOSAICARY_BASE_URL,
  parseMosaicarySkinPage,
  parseMosaicarySkinTags,
  type MosaicarySkin,
  type MosaicarySkinTag,
  type MosaicarySort,
} from "../../features/skins/mosaicary";
import { Button } from "../ui/Button";
import { SKIN_CARD_RENDER_SIZE } from "../../features/skins/thumbnail-renderer";

const PAGE_SIZE = 48;
const SORT_OPTIONS: ReadonlyArray<{ id: MosaicarySort; icon: typeof Flame }> = [
  { id: "popular", icon: Flame },
  { id: "today", icon: Clock3 },
  { id: "week", icon: Clock3 },
  { id: "newest", icon: Clock3 },
];

export type BrowseSkinSelection =
  | { kind: "mosaicary"; skin: MosaicarySkin; preview: SkinFilePreview }
  | { kind: "player"; lookup: MinecraftSkinLookup; preview: SkinFilePreview };

export interface BrowsePreviewSelectionState {
  selectedSkin: MosaicarySkin | null;
  selectedPreview: Omit<SkinFilePreview, "importToken"> | null;
  playerLookup: Omit<MinecraftSkinLookup, "importToken"> | null;
  playerPreviewActive: boolean;
}

export interface BrowsePreviewDescriptor {
  textureDataUrl: string | null;
  model: SkinModel;
  modelEditName: string | null;
  onModelChange?: (model: "classic" | "slim") => Promise<boolean>;
  details: ReactNode;
}

interface MosaicaryBrowserProps {
  activeAccount: Account | null;
  activeMinecraftSkin: MinecraftSkinPreview | null;
  activeLocalSkinId: string | null;
  activeSkinLoading: boolean;
  savedSkins: SkinEntry[];
  fallbackTextureDataUrl: string | null;
  fallbackModel: SkinModel;
  browsePreviewSelection: BrowsePreviewSelectionState;
  onBrowsePreviewSelectionChange: (update: (current: BrowsePreviewSelectionState) => BrowsePreviewSelectionState) => void;
  initialBrowseState: MosaicaryBrowseSessionState;
  onBrowseSessionChange: (state: MosaicaryBrowseSessionState) => void;
  onBrowseScrollPositionChange: (scrollTop: number) => void;
  onPreviewDescriptorChange: (descriptor: BrowsePreviewDescriptor | null) => void;
  transitionLoading: boolean;
  applicationCooldown: MicrosoftApplicationCooldownSnapshot;
  onMicrosoftRateLimit: ObserveMicrosoftRateLimit;
  onSavedSkinModelChange: (skinId: string, model: "classic" | "slim") => Promise<boolean>;
  onSave: (selection: BrowseSkinSelection, model: SkinModel) => Promise<SkinEntry>;
  onApply: (skin: SkinEntry) => Promise<Pick<MinecraftSkinPreview, "savedSkinId" | "model">>;
  onSignIn: () => void;
  onInitialLoadSettled?: () => void;
}

function stripImportToken<T extends { importToken: string }>(preview: T | null): Omit<T, "importToken"> | null {
  if (!preview) return null;
  const { importToken, ...persistedPreview } = preview;
  void importToken;
  return persistedPreview;
}

async function responseError(response: Response, provider: string): Promise<Error> {
  if (response.status === 429) return new Error(`${provider} is limiting requests. Wait a moment and try again.`);
  if (response.status === 404) return new Error(`${provider} could not find that skin or player.`);
  return new Error(`${provider} returned HTTP ${response.status}. Try again later.`);
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("The skin image could not be read."));
    reader.onerror = () => reject(new Error("The skin image could not be read."));
    reader.readAsDataURL(blob);
  });
}

async function prepareMosaicarySkin(skin: MosaicarySkin): Promise<SkinFilePreview> {
  if (isTauri()) {
    return invoke<SkinFilePreview>("prepare_mosaicary_skin_import", { skinId: skin.id });
  }
  const imageUrl = new URL(skin.png);
  imageUrl.searchParams.set("for", "view");
  const response = await fetch(imageUrl);
  if (!response.ok) throw await responseError(response, "Mosaicary");
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("image/png")) {
    throw new Error("Mosaicary did not return a PNG skin image.");
  }
  const blob = await response.blob();
  if (blob.size > 2 * 1024 * 1024) throw new Error("This skin image is larger than Fable supports.");
  const textureDataUrl = await readBlobAsDataUrl(blob);
  return { importToken: "", suggestedName: skin.name, textureDataUrl, thumbnailDataUrl: skin.front };
}

function modelLabel(model: SkinModel) {
  return model === "slim" ? "Slim" : "classic" === model ? "Classic" : "Auto-detect";
}

function openExternal(url: string) {
  if (isTauri()) {
    void openUrl(url).catch((error: unknown) => console.warn("Unable to open the external skin page.", error));
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function MosaicaryBrowser({
  activeAccount,
  activeMinecraftSkin,
  activeLocalSkinId,
  activeSkinLoading,
  savedSkins,
  fallbackTextureDataUrl,
  fallbackModel,
  browsePreviewSelection,
  onBrowsePreviewSelectionChange,
  initialBrowseState,
  onBrowseSessionChange,
  onBrowseScrollPositionChange,
  onPreviewDescriptorChange,
  applicationCooldown,
  onMicrosoftRateLimit,
  onSavedSkinModelChange,
  onSave,
  onApply,
  onSignIn,
  onInitialLoadSettled,
  transitionLoading,
}: MosaicaryBrowserProps) {
  const { t } = useTranslation("accounts");
  const [query, setQuery] = useState(initialBrowseState.query);
  const [debouncedQuery, setDebouncedQuery] = useState(initialBrowseState.query.trim());
  const [searchMode, setSearchMode] = useState<"skins" | "player">(initialBrowseState.searchMode);
  const [sort, setSort] = useState<MosaicarySort>(initialBrowseState.sort);
  const [tags, setTags] = useState<MosaicarySkinTag[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>(initialBrowseState.selectedTags);
  const [skins, setSkins] = useState<MosaicarySkin[]>([]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(0);
  const [page, setPage] = useState(initialBrowseState.searchMode === "player" ? 1 : initialBrowseState.page);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tagError, setTagError] = useState<string | null>(null);
  const selectedSkin = browsePreviewSelection.selectedSkin;
  const [selectedPreviewImportToken, setSelectedPreviewImportToken] = useState("");
  const selectedPreview = useMemo(
    () => browsePreviewSelection.selectedPreview
      ? { ...browsePreviewSelection.selectedPreview, importToken: selectedPreviewImportToken }
      : null,
    [browsePreviewSelection.selectedPreview, selectedPreviewImportToken],
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  const [playerLookupImportToken, setPlayerLookupImportToken] = useState("");
  const playerLookup = useMemo(
    () => browsePreviewSelection.playerLookup
      ? { ...browsePreviewSelection.playerLookup, importToken: playerLookupImportToken }
      : null,
    [browsePreviewSelection.playerLookup, playerLookupImportToken],
  );
  const [playerLoading, setPlayerLoading] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const playerPreviewActive = browsePreviewSelection.playerPreviewActive;
  const [savedEntries, setSavedEntries] = useState<Record<string, SkinEntry>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [applyState, dispatchApplyState] = useReducer(reduceSkinApplicationState, initialSkinApplicationState);
  const [applyBusy, setApplyBusy] = useState(false);
  const applicationCooldownMessage = applicationCooldown.message === "SKIN_COOLDOWN_WAIT"
    ? t("skins.cooldown.wait", { seconds: Math.ceil(applicationCooldown.remainingMs / 1000) })
    : applicationCooldown.message;
  const activeTokenRef = useRef<string | null>(null);
  const applyInFlightRef = useRef(false);
  const initialLoadSettledRef = useRef(false);
  const onInitialLoadSettledRef = useRef(onInitialLoadSettled);
  onInitialLoadSettledRef.current = onInitialLoadSettled;
  const selectionKeyRef = useRef<string | null>(null);
  const previewSequenceRef = useRef(0);
  const playerSequenceRef = useRef(0);
  const queryRef = useRef(query);
  queryRef.current = query;
  const selectedPreviewRef = useRef(selectedPreview);
  selectedPreviewRef.current = selectedPreview;
  const playerLookupRef = useRef(playerLookup);
  playerLookupRef.current = playerLookup;
  const browserPanelRef = useRef<HTMLElement>(null);
  const scrollRestorePendingRef = useRef<number | null>(initialBrowseState.scrollTop);
  const restoredSkinIdRef = useRef(initialBrowseState.selectedSkin?.id ?? null);
  const initialFilterKeyRef = useRef(JSON.stringify([
    initialBrowseState.query.trim(),
    initialBrowseState.searchMode,
    initialBrowseState.sort,
    initialBrowseState.selectedTags,
  ]));
  const initialPageRef = useRef(initialBrowseState.searchMode === "player" ? 1 : initialBrowseState.page);

  const updateBrowseSelection = useCallback(
    (update: Partial<BrowsePreviewSelectionState>) => {
      onBrowsePreviewSelectionChange((current) => ({ ...current, ...update }));
    },
    [onBrowsePreviewSelectionChange],
  );
  const setBrowsePlayerLookup = useCallback((lookup: MinecraftSkinLookup | null) => {
    setPlayerLookupImportToken(lookup?.importToken ?? "");
    updateBrowseSelection({ playerLookup: stripImportToken(lookup) });
  }, [updateBrowseSelection]);
  const setBrowseSelectedPreview = useCallback((preview: SkinFilePreview | null) => {
    setSelectedPreviewImportToken(preview?.importToken ?? "");
    updateBrowseSelection({ selectedPreview: stripImportToken(preview) });
  }, [updateBrowseSelection]);

  useEffect(() => {
    onBrowseSessionChange({
      query,
      searchMode,
      sort,
      selectedTags,
      page,
      scrollTop: scrollRestorePendingRef.current
        ?? browserPanelRef.current?.scrollTop
        ?? initialBrowseState.scrollTop,
      selectedSkin,
      canHibernate: !previewLoading && !playerLoading && !actionBusy && !applyBusy,
    });
  }, [
    actionBusy,
    applyBusy,
    initialBrowseState.scrollTop,
    onBrowseSessionChange,
    page,
    playerLoading,
    previewLoading,
    query,
    searchMode,
    selectedSkin,
    selectedTags,
    sort,
  ]);

  useLayoutEffect(() => {
    if (loading || loadingMore || scrollRestorePendingRef.current === null) return;
    if (!browserPanelRef.current) return;
    browserPanelRef.current.scrollTop = scrollRestorePendingRef.current;
    scrollRestorePendingRef.current = null;
  }, [loading, loadingMore, skins.length]);

  useEffect(() => () => onPreviewDescriptorChange(null), [onPreviewDescriptorChange]);

  const discardToken = useCallback((token = activeTokenRef.current, clearPreview = true) => {
    if (token && isTauri()) void invoke("discard_skin_import", { importToken: token }).catch(() => undefined);
    if (token && clearPreview) {
      if (selectedPreviewRef.current?.importToken === token) setSelectedPreviewImportToken("");
      if (playerLookupRef.current?.importToken === token) setPlayerLookupImportToken("");
    }
    if (token === activeTokenRef.current) activeTokenRef.current = null;
  }, []);

  const settleInitialLoad = useCallback(() => {
    if (initialLoadSettledRef.current) return;
    initialLoadSettledRef.current = true;
    onInitialLoadSettledRef.current?.();
  }, []);

  useEffect(() => {
    setSavedEntries({});
    setActionError(null);
  }, [activeAccount?.id]);

  const selectMosaicarySkin = useCallback(async (skin: MosaicarySkin) => {
    const sequence = ++previewSequenceRef.current;
    discardToken();
    dispatchApplyState({ type: "select", selectionKey: `${activeAccount?.id ?? "no-account"}:mosaicary:${skin.id}` });
    onBrowsePreviewSelectionChange((current) => ({
      ...current,
      selectedSkin: skin,
      selectedPreview: null,
      playerLookup: null,
      playerPreviewActive: false,
    }));
    setSelectedPreviewImportToken("");
    setPlayerLookupImportToken("");
    setActionError(null);
    setPreviewLoading(true);
    try {
      const preview = await prepareMosaicarySkin(skin);
      if (sequence !== previewSequenceRef.current) {
        discardToken(preview.importToken);
        return null;
      }
      activeTokenRef.current = preview.importToken || null;
      setSelectedPreviewImportToken(preview.importToken);
      onBrowsePreviewSelectionChange((current) => ({
        ...current,
        selectedPreview: stripImportToken(preview),
      }));
      return preview;
    } catch {
      if (sequence === previewSequenceRef.current) {
        setActionError(t("skins.browse.preparePreviewError"));
      }
      return null;
    } finally {
      if (sequence === previewSequenceRef.current) setPreviewLoading(false);
    }
  }, [activeAccount?.id, discardToken, onBrowsePreviewSelectionChange]);

  useEffect(() => {
    const restoredSkinId = restoredSkinIdRef.current;
    if (!restoredSkinId || selectedSkin?.id !== restoredSkinId) return;
    restoredSkinIdRef.current = null;
    if (!selectedPreview && !previewLoading) void selectMosaicarySkin(selectedSkin);
  }, [previewLoading, selectMosaicarySkin, selectedPreview, selectedSkin]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 350);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`${MOSAICARY_BASE_URL}/api/skins/tags?size=64`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw await responseError(response, "Mosaicary");
        return response.json();
      })
      .then((payload: unknown) => setTags(parseMosaicarySkinTags(payload).sort((a, b) => b.count - a.count)))
      .catch(() => {
        if (!controller.signal.aborted) setTagError(t("skins.browse.tagsUnavailable"));
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (searchMode !== "player") return;
    const sequence = ++playerSequenceRef.current;
    let active = true;
    setBrowsePlayerLookup(null);
    updateBrowseSelection({ playerPreviewActive: false });
    setPlayerError(null);
    if (!debouncedQuery) {
      setPlayerLoading(false);
      if (!queryRef.current.trim()) settleInitialLoad();
      return () => { active = false; };
    }
    const validationError = validateMinecraftUsername(debouncedQuery);
    if (validationError) {
      setPlayerError(validationError);
      setPlayerLoading(false);
      if (queryRef.current.trim() === debouncedQuery) settleInitialLoad();
      return () => { active = false; };
    }
    if (!isTauri()) {
      setPlayerError(t("skins.browse.lookupDesktopOnly"));
      setPlayerLoading(false);
      if (queryRef.current.trim() === debouncedQuery) settleInitialLoad();
      return () => { active = false; };
    }
    setPlayerLoading(true);
    void invoke<MinecraftSkinLookup>("lookup_minecraft_skin", { username: debouncedQuery })
      .then((result) => {
        if (!active || playerSequenceRef.current !== sequence) {
          discardToken(result.importToken);
          return;
        }
        discardToken();
        activeTokenRef.current = result.importToken;
        setBrowsePlayerLookup(result);
        updateBrowseSelection({ playerPreviewActive: true });
      })
      .catch((requestError: unknown) => {
        const rateLimit = parseMinecraftRateLimitError(requestError);
        if (rateLimit) onMicrosoftRateLimit(activeAccount?.id ?? "", rateLimit.retryAfterMs);
        if (active && playerSequenceRef.current === sequence) {
          setPlayerError(rateLimit ? t("skins.browse.rateLimit") : t("skins.browse.lookupFailed"));
        }
      })
      .finally(() => {
        if (active && playerSequenceRef.current === sequence) {
          setPlayerLoading(false);
          if (queryRef.current.trim() === debouncedQuery) settleInitialLoad();
        }
      });
    return () => { active = false; };
  }, [activeAccount?.id, debouncedQuery, discardToken, onMicrosoftRateLimit, searchMode, setBrowsePlayerLookup, settleInitialLoad, updateBrowseSelection]);

  useEffect(() => {
    if (searchMode === "player") {
      setSkins([]);
      setTotal(0);
      setPages(0);
      setLoading(false);
      setLoadingMore(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setError(null);
    if (page === 1) {
      setLoading(true);
      setSkins([]);
      setTotal(0);
      setPages(0);
    }
    else setLoadingMore(true);
    const filterKey = JSON.stringify([debouncedQuery.trim(), searchMode, sort, selectedTags]);
    const restoringLoadedPages = page > 1
      && page === initialPageRef.current
      && filterKey === initialFilterKeyRef.current;
    const requestedPages = restoringLoadedPages
      ? Array.from({ length: page }, (_, index) => index + 1)
      : [page];
    void (async () => {
      const restoredSkins: MosaicarySkin[] = [];
      for (const requestedPage of requestedPages) {
        const url = buildMosaicarySkinsUrl({
          query: debouncedQuery,
          sort,
          tags: selectedTags,
          page: requestedPage,
          per: PAGE_SIZE,
        });
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw await responseError(response, "Mosaicary");
        const payload: unknown = await response.json();
        if (controller.signal.aborted) return;
        const result = parseMosaicarySkinPage(payload);
        const dateFiltered = filterMosaicaryByPublishedDate(result.skins, sort);
        setPages(result.pages);
        setTotal(result.total);
        if (restoringLoadedPages) {
          const knownIds = new Set(restoredSkins.map((skin) => skin.id));
          restoredSkins.push(...dateFiltered.filter((skin) => {
            if (knownIds.has(skin.id)) return false;
            knownIds.add(skin.id);
            return true;
          }));
        } else {
          setSkins((current) => {
            if (requestedPage === 1) return dateFiltered;
            const knownIds = new Set(current.map((skin) => skin.id));
            const uniquePage = dateFiltered.filter((skin) => {
              if (knownIds.has(skin.id)) return false;
              knownIds.add(skin.id);
              return true;
            });
            return [...current, ...uniquePage];
          });
        }
      }
      if (!controller.signal.aborted && restoringLoadedPages) setSkins(restoredSkins);
    })()
      .catch(() => {
        if (!controller.signal.aborted) setError(t("skins.browse.loadError"));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
          settleInitialLoad();
        }
      });
    return () => controller.abort();
  }, [debouncedQuery, page, searchMode, selectMosaicarySkin, selectedTags, settleInitialLoad, sort]);

  useEffect(() => () => {
    previewSequenceRef.current += 1;
    playerSequenceRef.current += 1;
    discardToken(activeTokenRef.current, false);
  }, [discardToken]);

  const toggleSearchMode = () => {
    if (playerPreviewActive) discardToken();
    previewSequenceRef.current += 1;
    playerSequenceRef.current += 1;
    setSearchMode((current) => current === "skins" ? "player" : "skins");
    setBrowsePlayerLookup(null);
    updateBrowseSelection({ playerPreviewActive: false });
    setPlayerError(null);
    setPage(1);
  };

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDebouncedQuery(query.trim());
    setPage(1);
  };

  const clearSearch = () => {
    if (playerPreviewActive) discardToken();
    setQuery("");
    setDebouncedQuery("");
    setBrowsePlayerLookup(null);
    updateBrowseSelection({ playerPreviewActive: false });
    setPlayerError(null);
    setPage(1);
  };

  const toggleTag = (tag: string) => {
    setSelectedTags((current) => current.includes(tag) ? current.filter((value) => value !== tag) : [...current, tag].slice(0, 10));
    setPage(1);
  };

  const resetSort = (nextSort: MosaicarySort) => {
    setSort(nextSort);
    setPage(1);
  };

  const saveSelection = useCallback(async (selection: BrowseSkinSelection, model: SkinModel) => {
    if (!activeAccount || !isTauri()) {
      throw new Error(t("skins.browse.saveDesktopOnly"));
    }
    setActionBusy(true);
    setActionError(null);
    try {
      const entry = await onSave(selection, model);
      if (selection.kind === "mosaicary") {
        setSavedEntries((current) => ({ ...current, [selection.skin.id]: entry }));
        if (selectedSkin?.id === selection.skin.id) {
          activeTokenRef.current = null;
          setSelectedPreviewImportToken("");
        }
      } else {
        setSavedEntries((current) => ({ ...current, [`player:${selection.lookup.username.toLowerCase()}`]: entry }));
        activeTokenRef.current = null;
        setPlayerLookupImportToken("");
      }
      return entry;
    } finally {
      setActionBusy(false);
    }
  }, [activeAccount, onSave, selectedSkin]);

  const activeSkin = playerPreviewActive ? null : selectedSkin;
  const activePlayer = playerPreviewActive ? playerLookup : null;
  const activePreview = activePlayer ?? selectedPreview;
  const activeSavedEntry = activePlayer
    ? savedEntries[`player:${activePlayer.username.toLowerCase()}`]
    : activeSkin
      ? savedEntries[activeSkin.id] ?? savedSkins.find((entry) => entry.attribution?.page === activeSkin.page)
      : undefined;
  const activeModel: SkinModel = activeSavedEntry?.model
    ?? activePlayer?.model
    ?? activeSkin?.arms
    ?? fallbackModel;
  const activeTexture = activePreview?.textureDataUrl ?? fallbackTextureDataUrl;
  const currentSelection: BrowseSkinSelection | null = useMemo(() => activePlayer
    ? { kind: "player", lookup: activePlayer, preview: activePlayer }
    : activeSkin && selectedPreview
      ? { kind: "mosaicary", skin: activeSkin, preview: selectedPreview }
      : null, [activePlayer, activeSkin, selectedPreview]);

  const selectedModel: SkinModel = activeSavedEntry?.model
    ?? activePlayer?.model
    ?? activeSkin?.arms
    ?? fallbackModel;
  const updateActiveSavedSkinModel = useCallback(async (model: "classic" | "slim") => {
    if (!activeSavedEntry) return false;
    const updated = await onSavedSkinModelChange(activeSavedEntry.id, model);
    const entryKey = activePlayer
      ? `player:${activePlayer.username.toLowerCase()}`
      : activeSkin?.id;
    if (updated && entryKey) {
      setSavedEntries((current) => ({
        ...current,
        [entryKey]: { ...activeSavedEntry, model },
      }));
    }
    return updated;
  }, [activePlayer, activeSavedEntry, activeSkin, onSavedSkinModelChange]);
  const selectionIdentity = activePlayer
    ? `player:${activePlayer.username.toLowerCase()}:${selectedModel}`
    : activeSkin
      ? `mosaicary:${activeSkin.id}:${selectedModel}`
      : null;
  const currentSelectionKey = selectionIdentity
    ? `${activeAccount?.id ?? "no-account"}:${selectionIdentity}`
    : null;
  selectionKeyRef.current = currentSelectionKey;

  useEffect(() => {
    dispatchApplyState({ type: "select", selectionKey: currentSelectionKey });
    setActionError(null);
  }, [currentSelectionKey]);

  const applicationMode = getSkinApplicationMode(activeAccount, isTauri());
  const canApplySkin = applicationMode !== "unavailable";
  const requiresMicrosoftSignIn = activeAccount?.accountType === "microsoft" && applicationMode === "unavailable";
  const requiresAccountSelection = !activeAccount;
  const requiresDesktopApp = Boolean(activeAccount) && !isTauri();
  const activeModelMatches = selectedModel === "auto-detect" || activeMinecraftSkin?.model === selectedModel;
  const savedSelectionIsActive = Boolean(
    activeSavedEntry && activeMinecraftSkin?.savedSkinId === activeSavedEntry.id && activeModelMatches,
  );
  const localSelectionIsActive = Boolean(
    activeAccount?.accountType === "offline"
    && activeSavedEntry
    && activeLocalSkinId === activeSavedEntry.id
    && activeSavedEntry.model === selectedModel,
  );
  const previewMatchesCurrentSkin = Boolean(
    currentSelection
    && activeMinecraftSkin
    && currentSelection.preview.textureDataUrl === activeMinecraftSkin.textureDataUrl
    && activeModelMatches,
  );
  const applicationStateMatches = applyState.selectionKey === currentSelectionKey;
  const skinIsApplied = savedSelectionIsActive || localSelectionIsActive || previewMatchesCurrentSkin || Boolean(
    applicationStateMatches
    && applyState.phase === "applied"
    && activeSavedEntry?.id === applyState.appliedSkinId,
  );

  const applySelection = useCallback(async () => {
    if (!currentSelection || !currentSelectionKey || applyBusy || applyInFlightRef.current) return;
    if (!canApplySkin || activeSkinLoading) return;
    const requestKey = currentSelectionKey;
    applyInFlightRef.current = true;
    setApplyBusy(true);
    dispatchApplyState({ type: "start", selectionKey: requestKey });
    setActionError(null);
    try {
      let selection = currentSelection;
      if (selection.kind === "mosaicary" && !selection.preview.importToken) {
        setPreviewLoading(true);
        const preview = await prepareMosaicarySkin(selection.skin);
        activeTokenRef.current = preview.importToken || null;
        if (selectionKeyRef.current === requestKey) setBrowseSelectedPreview(preview);
        selection = { ...selection, preview };
        setPreviewLoading(false);
      } else if (selection.kind === "player" && !selection.preview.importToken) {
        const lookup = await invoke<MinecraftSkinLookup>("lookup_minecraft_skin", { username: selection.lookup.username });
        activeTokenRef.current = lookup.importToken;
        if (selectionKeyRef.current === requestKey) setBrowsePlayerLookup(lookup);
        selection = { kind: "player", lookup, preview: lookup };
      }
      let saved = activeSavedEntry;
      if (!saved) saved = await saveSelection(selection, selectedModel);
      const confirmed = await onApply(saved);
      if (confirmed.savedSkinId !== saved.id || (saved.model !== "auto-detect" && confirmed.model !== saved.model)) {
        throw new Error("Minecraft did not confirm the selected skin as active.");
      }
      dispatchApplyState({ type: "success", selectionKey: requestKey, skinId: saved.id });
    } catch (requestError) {
      const message = t("skins.errors.applySkin");
      dispatchApplyState({ type: "failure", selectionKey: requestKey, error: message });
      if (selectionKeyRef.current === requestKey) setActionError(null);
    } finally {
      setPreviewLoading(false);
      applyInFlightRef.current = false;
      setApplyBusy(false);
    }
  }, [activeAccount, activeSavedEntry, activeSkinLoading, applicationCooldown.blocked, applyBusy, canApplySkin, currentSelection, currentSelectionKey, onApply, saveSelection, selectedModel, t]);

  const handlePlayerSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDebouncedQuery(query.trim());
    setPage(1);
  };

  const browseDetails = useMemo(() => (
    <div className="mosaicary-selected-details">
      <div className="mosaicary-skin-identity">
        <h3 title={activePlayer?.username ?? activeSkin?.name}>{activePlayer?.username ?? activeSkin?.name ?? t("skins.browse.choose")}</h3>
      </div>
      <Button
        type="button"
        variant={skinIsApplied ? "secondary" : "primary"}
        className={`mosaicary-apply-button${skinIsApplied ? " applied" : ""}`}
        icon={skinIsApplied ? <Check size={17} /> : undefined}
        isLoading={applyBusy || applicationCooldown.applying}
        disabled={!currentSelection || previewLoading || actionBusy || applyBusy || !canApplySkin || activeSkinLoading || skinIsApplied || (activeAccount?.accountType === "microsoft" && applicationCooldown.blocked)}
        onClick={() => void applySelection()}
        title={activeAccount?.accountType === "offline" ? t("skins.browse.offlineTitle") : t("skins.browse.accountTitle")}
      >{activeAccount?.accountType === "microsoft" && applicationCooldownMessage
        ? applicationCooldownMessage
        : applyBusy ? t("skins.apply.applying") : applicationCooldown.applying ? t("skins.apply.applying") : skinIsApplied ? t("skins.apply.applied") : applicationStateMatches && applyState.phase === "failed" ? t("skins.apply.retry") : requiresAccountSelection ? t("skins.apply.selectAccount") : requiresMicrosoftSignIn ? t("skins.apply.signIn") : requiresDesktopApp ? t("skins.apply.openDesktop") : !currentSelection ? t("skins.browse.choose") : activeSkinLoading ? t("skins.browse.checking") : previewLoading ? t("skins.browse.preparing") : t("skins.apply.action")}</Button>
      {requiresAccountSelection ? <p className="mosaicary-auth-note">{t("skins.browse.selectAccount")}</p> : null}
      {requiresDesktopApp ? <p className="mosaicary-auth-note">{t("skins.browse.desktopOnly")}</p> : null}
      {requiresMicrosoftSignIn ? (
        <>
          <p className="mosaicary-auth-note">{t("skins.browse.microsoftRequired")}</p>
          <Button type="button" variant="secondary" onClick={onSignIn}>{t("skins.browse.signInMicrosoft")}</Button>
        </>
      ) : null}
      {localSelectionIsActive ? <p className="mosaicary-auth-note" role="status">{t("skins.browse.appliedLocally")}</p> : null}
      {applyState.error && applicationStateMatches ? <p className="mosaicary-action-error" role="alert">{applyState.error}</p> : null}
      {activeAccount?.accountType === "microsoft" && applyState.error && applicationStateMatches && /sign in again|requires sign-in|expired|authentication/i.test(applyState.error) ? (
        <Button type="button" variant="secondary" onClick={onSignIn}>{t("skins.browse.signInMicrosoft")}</Button>
      ) : null}
      {activeSkin ? (
        <a className="mosaicary-original-link" href={activeSkin.page} target="_blank" rel="noreferrer" onClick={(event) => { if (isTauri()) { event.preventDefault(); openExternal(activeSkin.page); } }}>
          <ExternalLink size={15} aria-hidden="true" />{t("skins.browse.viewOn")}
        </a>
      ) : null}
      {actionError ? <p className="mosaicary-action-error" role="alert">{actionError}</p> : null}
      {previewLoading ? <p className="mosaicary-preview-status" role="status">{t("skins.browse.preparingSelected")}</p> : null}
    </div>
  ), [
    activeAccount?.accountType,
    activePlayer?.username,
    activeSkin,
    activeSkinLoading,
    actionBusy,
    actionError,
    applicationCooldown.applying,
    applicationCooldown.blocked,
    applicationCooldownMessage,
    applicationStateMatches,
    applyBusy,
    applySelection,
    applyState.error,
    applyState.phase,
    canApplySkin,
    currentSelection,
    localSelectionIsActive,
    onSignIn,
    previewLoading,
    requiresAccountSelection,
    requiresDesktopApp,
    requiresMicrosoftSignIn,
    skinIsApplied,
    t,
  ]);
  const browsePreviewDescriptor = useMemo<BrowsePreviewDescriptor>(() => ({
    textureDataUrl: activeTexture,
    model: activeModel,
    modelEditName: activeSavedEntry?.name ?? null,
    onModelChange: activeSavedEntry ? updateActiveSavedSkinModel : undefined,
    details: browseDetails,
  }), [activeModel, activeSavedEntry, activeTexture, browseDetails, updateActiveSavedSkinModel]);

  useLayoutEffect(() => {
    onPreviewDescriptorChange(browsePreviewDescriptor);
  }, [browsePreviewDescriptor, onPreviewDescriptorChange]);

  return (
      <section
        ref={browserPanelRef}
        className={`mosaicary-browser-panel${transitionLoading ? "" : " skins-panel-reveal"}`}
        aria-label={t("skins.browse.catalogueAria")}
        onScroll={(event) => onBrowseScrollPositionChange(event.currentTarget.scrollTop)}
      >
        {transitionLoading ? (
          <div className="skin-library-loading" role="status" aria-live="polite">
            <span className="skin-loading-block" aria-hidden="true" />
            <span>{t("skins.browse.loadingSkins")}</span>
          </div>
        ) : (
          <>
        <form className="mosaicary-browser-toolbar" onSubmit={searchMode === "player" ? handlePlayerSearch : submitSearch}>
          <div className="mosaicary-search-field">
            <Search size={17} aria-hidden="true" />
            <input
              type="search"
              name="skin-query"
              autoComplete="off"
              spellCheck={false}
              placeholder={t("skins.browse.searchPlaceholder")}
              aria-label={searchMode === "player" ? t("skins.browse.playerSearchAria") : t("skins.browse.skinSearchAria")}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(1);
                if (searchMode === "player") {
                  playerSequenceRef.current += 1;
                  setPlayerLoading(false);
                  if (playerPreviewActive) discardToken();
                  setBrowsePlayerLookup(null);
                  updateBrowseSelection({ playerPreviewActive: false });
                  setPlayerError(null);
                }
              }}
            />
            {query ? <button type="button" className="mosaicary-clear-search" aria-label={t("skins.browse.clearSearch")} title={t("skins.browse.clearSearch")} onClick={clearSearch}><X size={15} /></button> : null}
            <button
              type="button"
              className={`mosaicary-player-mode${searchMode === "player" ? " active" : ""}`}
              aria-label={searchMode === "player" ? t("skins.browse.switchCatalogue") : t("skins.browse.switchPlayer")}
              aria-pressed={searchMode === "player"}
              title={searchMode === "player" ? t("skins.browse.searchSkinsTitle") : t("skins.browse.lookupTitle")}
              onClick={toggleSearchMode}
            ><UserRound size={15} aria-hidden="true" /><span>{t("skins.browse.player")}</span></button>
          </div>
          <div className="mosaicary-sort" role="group" aria-label={t("skins.browse.sortAria")}>
            {SORT_OPTIONS.map(({ id, icon: Icon }) => (
              <button key={id} type="button" className={sort === id ? "active" : ""} aria-pressed={sort === id} disabled={searchMode === "player"} onClick={() => resetSort(id)}>
                <Icon size={15} aria-hidden="true" /><span>{t(`skins.browse.sort.${id}`)}</span>
              </button>
            ))}
          </div>
        </form>
          <div className="mosaicary-tag-scroll" role="group" aria-label={t("skins.browse.tagsAria")} aria-describedby={tagError ? "mosaicary-tag-error" : undefined}>
            {tags.slice(0, 16).map(({ tag, count }) => (
              <button key={tag} type="button" className={selectedTags.includes(tag) ? "active" : ""} aria-pressed={selectedTags.includes(tag)} disabled={searchMode === "player"} onClick={() => toggleTag(tag)} title={t("skins.browse.taggedCount", { count, tag })}>
                {tag}
              </button>
            ))}
            {!tags.length && !tagError ? <span className="mosaicary-tag-placeholder" aria-hidden="true" /> : null}
        </div>
        {tagError ? <p className="mosaicary-tag-error" id="mosaicary-tag-error" role="status">{t("skins.browse.tagsUnavailable")}</p> : null}

        {searchMode === "player" ? (
          <div className="mosaicary-player-search-content">
            {playerLoading ? <div className="mosaicary-player-status" role="status">{t("skins.browse.lookingUp")}</div> : null}
            {playerError ? <p className="mosaicary-catalogue-error" role="alert">{playerError}</p> : null}
            {playerLookup ? (
              <article className="mosaicary-player-result">
                <img src={playerLookup.thumbnailDataUrl} alt={t("skins.browse.headPreviewAria", { name: playerLookup.username })} width="56" height="56" />
                <div>
                  <h3>{playerLookup.username}</h3>
                  <p>{playerLookup.modelKnown ? modelLabel(playerLookup.model) : t("skins.browse.classicFallback")} · {t("skins.browse.javaProfile")}</p>
                </div>
                <Button type="button" variant="secondary" icon={<Check size={15} />} aria-pressed={playerPreviewActive} onClick={() => updateBrowseSelection({ playerPreviewActive: true })}>
                  {playerPreviewActive ? t("skins.browse.previewing") : t("skins.browse.previewSkin")}
                </Button>
              </article>
            ) : !playerLoading && !playerError ? (
              <div className="mosaicary-player-empty"><UserRound size={22} aria-hidden="true" /><p>{t("skins.browse.enterUsername")}</p></div>
            ) : null}
          </div>
        ) : (
          <>
            <div className="mosaicary-catalogue-heading">
              <p role="status">{sort === "today" || sort === "week"
                ? t("skins.browse.recentCount", { count: skins.length })
                : t("skins.browse.catalogueCount", { visible: skins.length.toLocaleString(), total: total.toLocaleString() })}</p>
              <span>{sort === "today" || sort === "week" ? t("skins.browse.newestSourcePage") : t("skins.browse.page")}{page}{pages ? t("skins.browse.ofPages", { total: pages.toLocaleString() }) : ""}</span>
            </div>
            {error ? <div className="mosaicary-catalogue-error" role="alert">{error}</div> : null}
            {loading && page === 1 ? (
              <div className="mosaicary-skin-grid" aria-label={t("skins.browse.loadingSkins")}>
                {Array.from({ length: 10 }, (_, index) => <div key={index} className="mosaicary-skin-skeleton" aria-hidden="true" />)}
              </div>
            ) : skins.length ? (
              <div className="mosaicary-skin-grid" aria-label={t("skins.browse.communitySkins")}>
                {skins.map((skin) => {
                  const selected = selectedSkin?.id === skin.id && !playerPreviewActive;
                  return (
                    <article key={skin.id} className={`mosaicary-skin-card${selected ? " selected" : ""}`}>
                      <button type="button" className="mosaicary-skin-select" aria-label={t("skins.browse.previewName", { name: skin.name })} aria-pressed={selected} onClick={() => void selectMosaicarySkin(skin)}>
                        <img
                          src={skin.render}
                          alt=""
                          width={SKIN_CARD_RENDER_SIZE}
                          height={SKIN_CARD_RENDER_SIZE}
                          loading="lazy"
                          decoding="async"
                          onError={(event) => {
                            const image = event.currentTarget;
                            if (image.src !== skin.front) image.src = skin.front;
                            else image.classList.add("failed");
                          }}
                        />
                        {selected ? <span className="mosaicary-selection-indicator" aria-hidden="true"><Check size={13} /></span> : null}
                      </button>
                    </article>
                  );
                })}
              </div>
            ) : !loading && !error ? (
              <div className="mosaicary-catalogue-empty"><Search size={23} aria-hidden="true" /><p>{t("skins.browse.noMatches")}</p><span>{t("skins.browse.noMatchesHelp")}</span></div>
            ) : null}
            {page < pages ? (
              <Button type="button" variant="secondary" className="mosaicary-load-more" isLoading={loadingMore} disabled={loadingMore} onClick={() => setPage((current) => current + 1)}>
                {loadingMore ? t("skins.browse.loading") : t("skins.browse.loadMore")}
              </Button>
            ) : null}
          </>
        )}
        </>
      )}
      </section>
  );
}