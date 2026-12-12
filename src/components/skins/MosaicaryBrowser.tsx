// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useReducer, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Check, Clock3, ExternalLink, Flame, Search, UserRound, X } from "lucide-react";
import { SkinPreview } from "./SkinPreview";
import type { Account } from "../../types/instance";
import type { MinecraftSkinLookup, MinecraftSkinPreview, SkinEntry, SkinFilePreview, SkinModel } from "../../features/skins/model";
import { parseMinecraftRateLimitError, type MicrosoftApplicationCooldownSnapshot, type ObserveMicrosoftRateLimit } from "../../features/skins/application-cooldown";
import { validateMinecraftUsername } from "../../features/skins/model";
import { getSkinApplicationMode, initialSkinApplicationState, reduceSkinApplicationState } from "../../features/skins/application-state";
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

interface MosaicaryBrowserProps {
  activeAccount: Account | null;
  activeMinecraftSkin: MinecraftSkinPreview | null;
  activeLocalSkinId: string | null;
  activeSkinLoading: boolean;
  savedSkins: SkinEntry[];
  fallbackTextureDataUrl: string | null;
  fallbackModel: SkinModel;
  fallbackLabel: string;
  applicationCooldown: MicrosoftApplicationCooldownSnapshot;
  onMicrosoftRateLimit: ObserveMicrosoftRateLimit;
  reducedMotion: boolean;
  onSavedSkinModelChange: (skinId: string, model: "classic" | "slim") => Promise<boolean>;
  onSave: (selection: BrowseSkinSelection, model: SkinModel) => Promise<SkinEntry>;
  onApply: (skin: SkinEntry) => Promise<Pick<MinecraftSkinPreview, "savedSkinId" | "model">>;
  onSignIn: () => void;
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
  fallbackLabel,
  applicationCooldown,
  onMicrosoftRateLimit,
  reducedMotion,
  onSavedSkinModelChange,
  onSave,
  onApply,
  onSignIn,
}: MosaicaryBrowserProps) {
  const { t } = useTranslation("accounts");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"skins" | "player">("skins");
  const [sort, setSort] = useState<MosaicarySort>("popular");
  const [tags, setTags] = useState<MosaicarySkinTag[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [skins, setSkins] = useState<MosaicarySkin[]>([]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tagError, setTagError] = useState<string | null>(null);
  const [selectedSkin, setSelectedSkin] = useState<MosaicarySkin | null>(null);
  const [selectedPreview, setSelectedPreview] = useState<SkinFilePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [playerLookup, setPlayerLookup] = useState<MinecraftSkinLookup | null>(null);
  const [playerLoading, setPlayerLoading] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [playerPreviewActive, setPlayerPreviewActive] = useState(false);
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
  const selectionKeyRef = useRef<string | null>(null);
  const previewSequenceRef = useRef(0);
  const playerSequenceRef = useRef(0);

  const discardToken = useCallback((token = activeTokenRef.current, clearPreview = true) => {
    if (token && isTauri()) void invoke("discard_skin_import", { importToken: token }).catch(() => undefined);
    if (token && clearPreview) {
      setSelectedPreview((current) => current?.importToken === token ? { ...current, importToken: "" } : current);
      setPlayerLookup((current) => current?.importToken === token ? { ...current, importToken: "" } : current);
    }
    if (token === activeTokenRef.current) activeTokenRef.current = null;
  }, []);

  useEffect(() => {
    setSavedEntries({});
    setActionError(null);
  }, [activeAccount?.id]);

  const selectMosaicarySkin = useCallback(async (skin: MosaicarySkin) => {
    const sequence = ++previewSequenceRef.current;
    discardToken();
    dispatchApplyState({ type: "select", selectionKey: `${activeAccount?.id ?? "no-account"}:mosaicary:${skin.id}` });
    setSelectedSkin(skin);
    setSelectedPreview(null);
    setPlayerPreviewActive(false);
    setPlayerLookup(null);
    setActionError(null);
    setPreviewLoading(true);
    try {
      const preview = await prepareMosaicarySkin(skin);
      if (sequence !== previewSequenceRef.current) {
        discardToken(preview.importToken);
        return null;
      }
      activeTokenRef.current = preview.importToken || null;
      setSelectedPreview(preview);
      return preview;
    } catch {
      if (sequence === previewSequenceRef.current) {
        setActionError(t("skins.browse.preparePreviewError"));
      }
      return null;
    } finally {
      if (sequence === previewSequenceRef.current) setPreviewLoading(false);
    }
  }, [activeAccount?.id, discardToken]);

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
    setPlayerLookup(null);
    setPlayerPreviewActive(false);
    setPlayerError(null);
    if (!debouncedQuery) {
      setPlayerLoading(false);
      return () => { active = false; };
    }
    const validationError = validateMinecraftUsername(debouncedQuery);
    if (validationError) {
      setPlayerError(validationError);
      setPlayerLoading(false);
      return () => { active = false; };
    }
    if (!isTauri()) {
      setPlayerError(t("skins.browse.lookupDesktopOnly"));
      setPlayerLoading(false);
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
        setPlayerLookup(result);
        setPlayerPreviewActive(true);
      })
      .catch((requestError: unknown) => {
        const rateLimit = parseMinecraftRateLimitError(requestError);
        if (rateLimit) onMicrosoftRateLimit(activeAccount?.id ?? "", rateLimit.retryAfterMs);
        if (active && playerSequenceRef.current === sequence) {
          setPlayerError(rateLimit ? t("skins.browse.rateLimit") : t("skins.browse.lookupFailed"));
        }
      })
      .finally(() => {
        if (active && playerSequenceRef.current === sequence) setPlayerLoading(false);
      });
    return () => { active = false; };
  }, [activeAccount?.id, debouncedQuery, discardToken, onMicrosoftRateLimit, searchMode]);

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
    const url = buildMosaicarySkinsUrl({
      query: debouncedQuery,
      sort,
      tags: selectedTags,
      page,
      per: PAGE_SIZE,
    });
    void fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw await responseError(response, "Mosaicary");
        return response.json();
      })
      .then((payload: unknown) => {
        if (controller.signal.aborted) return;
        const result = parseMosaicarySkinPage(payload);
        const dateFiltered = filterMosaicaryByPublishedDate(result.skins, sort);
        setPages(result.pages);
        setTotal(result.total);
        setSkins((current) => {
          if (page === 1) return dateFiltered;
          const knownIds = new Set(current.map((skin) => skin.id));
          const uniquePage = dateFiltered.filter((skin) => {
            if (knownIds.has(skin.id)) return false;
            knownIds.add(skin.id);
            return true;
          });
          return [...current, ...uniquePage];
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(t("skins.browse.loadError"));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      });
    return () => controller.abort();
  }, [debouncedQuery, page, searchMode, selectMosaicarySkin, selectedTags, sort]);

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
    setPlayerLookup(null);
    setPlayerPreviewActive(false);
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
    setPlayerLookup(null);
    setPlayerPreviewActive(false);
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

  const saveSelection = async (selection: BrowseSkinSelection, model: SkinModel) => {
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
          setSelectedPreview((current) => current ? { ...current, importToken: "" } : current);
        }
      } else {
        setSavedEntries((current) => ({ ...current, [`player:${selection.lookup.username.toLowerCase()}`]: entry }));
        activeTokenRef.current = null;
        setPlayerLookup((current) => current ? { ...current, importToken: "" } : current);
      }
      return entry;
    } finally {
      setActionBusy(false);
    }
  };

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
  const activeLabel = activePlayer
    ? t("skins.browse.minecraftSkinFor", { username: activePlayer.username })
    : activeSkin?.name ?? fallbackLabel;
  const currentSelection: BrowseSkinSelection | null = activePlayer
    ? { kind: "player", lookup: activePlayer, preview: activePlayer }
    : activeSkin && selectedPreview
      ? { kind: "mosaicary", skin: activeSkin, preview: selectedPreview }
      : null;

  const selectedModel: SkinModel = activeSavedEntry?.model
    ?? activePlayer?.model
    ?? activeSkin?.arms
    ?? fallbackModel;
  const updateActiveSavedSkinModel = async (model: "classic" | "slim") => {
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
  };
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

  const applySelection = async () => {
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
        if (selectionKeyRef.current === requestKey) setSelectedPreview(preview);
        selection = { ...selection, preview };
        setPreviewLoading(false);
      } else if (selection.kind === "player" && !selection.preview.importToken) {
        const lookup = await invoke<MinecraftSkinLookup>("lookup_minecraft_skin", { username: selection.lookup.username });
        activeTokenRef.current = lookup.importToken;
        if (selectionKeyRef.current === requestKey) setPlayerLookup(lookup);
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
  };

  const handlePlayerSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDebouncedQuery(query.trim());
    setPage(1);
  };

  return (
    <div className="skins-workspace skins-workspace-browse">
      <SkinPreview
        textureDataUrl={activeTexture}
        capeTextureDataUrl={null}
        model={activeModel}
        label={activeLabel}
        reducedMotion={reducedMotion}
        modelEditName={activeSavedEntry?.name ?? null}
        onModelChange={activeSavedEntry ? updateActiveSavedSkinModel : undefined}
        showCapeControls={false}
        browsePreview
        browseDetails={(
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
        )}
      />

      <section className="mosaicary-browser-panel" aria-label={t("skins.browse.catalogueAria")}>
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
                  setPlayerLookup(null);
                  setPlayerPreviewActive(false);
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
                <Button type="button" variant="secondary" icon={<Check size={15} />} aria-pressed={playerPreviewActive} onClick={() => setPlayerPreviewActive(true)}>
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
      </section>
    </div>
  );
}