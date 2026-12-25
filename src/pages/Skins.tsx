// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ChevronDown,
  Grid2X2,
  Info,
  List,
  Plus,
  Search,
  Shirt,
  Trash2,
  Upload,
} from "lucide-react";
import { Button } from "../components/ui/Button";
import { AnchoredPopover } from "../components/ui/AnchoredPopover";
import { AnchoredSelect } from "../components/ui/AnchoredSelect";
import { Modal } from "../components/ui/Modal";
import { SkinLibraryCard } from "../components/skins/SkinLibraryCard";
import { SkinPreview } from "../components/skins/SkinPreview";
import { MosaicaryBrowser, type BrowsePreviewDescriptor, type BrowsePreviewSelectionState, type BrowseSkinSelection } from "../components/skins/MosaicaryBrowser";
import { CapeLibrarySection } from "../components/skins/CapeLibrarySection";
import { filterDefaultSkins, filterSkinEntries, getSkinModelLabel, SKIN_TABS, type CapeEntry, type MinecraftSkinPreview, type SkinAttribution, type SkinEntry, type SkinFilePreview, type SkinLibrary, type SkinModel, type SkinTab, type SkinView } from "../features/skins/model";
import { getSkinApplicationMode, initialSkinApplicationState, isOfflineSkinConfirmed, reduceSkinApplicationState } from "../features/skins/application-state";
import { MicrosoftApplicationCooldownManager, parseMinecraftRateLimitError, type ObserveMicrosoftRateLimit, type RunMicrosoftApplication } from "../features/skins/application-cooldown";
import { DEFAULT_SKINS_EXPANDED_KEY, readExpandedPreference, SAVED_SKINS_EXPANDED_KEY, writeExpandedPreference } from "../features/skins/section-preferences";
import { retainMosaicaryBrowseSessionState, type MosaicaryBrowseSessionState, type SkinsSessionState } from "../features/skins/session-state";
import { DEFAULT_SKINS, getDefaultSkin } from "../features/skins/default-skins";
import { parseMotionDurationMs, type AnimationIntensity } from "../features/motion/tokens";
import { getSkinTabTransitionDurationMs, initialSkinTabTransitionState, isSkinTabTransitionComplete, reduceSkinTabTransition } from "../features/skins/tab-transition";
import type { Account } from "../types/instance";

interface SkinsProps {
  activeAccount: Account | null;
  onShowToast: (message: string) => void;
  onSkinSelectionChange: () => void;
  onSignIn: () => void;
  reducedMotion: boolean;
  initialSessionState?: SkinsSessionState;
  onSessionStateChange?: (state: SkinsSessionState) => void;
}

type PendingImport = SkinFilePreview;

const EMPTY_LIBRARY: SkinLibrary = { skins: [], selectedSkinId: null };
const EMPTY_BROWSE_PREVIEW: BrowsePreviewSelectionState = {
  selectedSkin: null,
  selectedPreview: null,
  playerLookup: null,
  playerPreviewActive: false,
};
const EMPTY_BROWSE_SESSION: MosaicaryBrowseSessionState = {
  query: "",
  searchMode: "skins",
  sort: "popular",
  selectedTags: [],
  page: 1,
  scrollTop: 0,
  selectedSkin: null,
  canHibernate: true,
};

function limitedSkinName(name: string, fallback: string) {
  return Array.from(name.trim()).slice(0, 40).join("") || fallback;
}

export function Skins({
  activeAccount,
  onShowToast,
  onSkinSelectionChange,
  onSignIn,
  reducedMotion,
  initialSessionState,
  onSessionStateChange,
}: SkinsProps) {
  const { t } = useTranslation("accounts");
  const accountId = activeAccount?.id ?? null;
  const accountType = activeAccount?.accountType ?? null;
  const activeAccountIdRef = useRef(accountId);
  activeAccountIdRef.current = accountId;
  const [tab, setTab] = useState<SkinTab>(initialSessionState?.tab ?? "my-skins");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [tabTransition, dispatchTabTransition] = useReducer(reduceSkinTabTransition, initialSkinTabTransitionState);
  const [browsePreviewSelection, setBrowsePreviewSelection] = useState<BrowsePreviewSelectionState>(() => (
    initialSessionState?.browse?.selectedSkin
      ? { ...EMPTY_BROWSE_PREVIEW, selectedSkin: initialSessionState.browse.selectedSkin }
      : EMPTY_BROWSE_PREVIEW
  ));
  const [browseSessionState, setBrowseSessionState] = useState<MosaicaryBrowseSessionState>(
    () => initialSessionState?.browse ?? EMPTY_BROWSE_SESSION,
  );
  const browseScrollTopRef = useRef(initialSessionState?.browse?.scrollTop ?? 0);
  const previousTabRef = useRef(tab);
  const [browsePreviewDescriptor, setBrowsePreviewDescriptor] = useState<BrowsePreviewDescriptor | null>(null);
  const transitionIdRef = useRef(0);
  const transitionTimerRef = useRef<number | null>(null);
  const [savedExpanded, setSavedExpanded] = useState(initialSessionState?.savedExpanded ?? readExpandedPreference(SAVED_SKINS_EXPANDED_KEY));
  const [defaultsExpanded, setDefaultsExpanded] = useState(initialSessionState?.defaultsExpanded ?? readExpandedPreference(DEFAULT_SKINS_EXPANDED_KEY));
  const [skinDropActive, setSkinDropActive] = useState(false);
  const [view, setView] = useState<SkinView>(initialSessionState?.view ?? "grid");
  const [query, setQuery] = useState(initialSessionState?.query ?? "");
  const [library, setLibrary] = useState<SkinLibrary>(EMPTY_LIBRARY);
  const [libraryAccountId, setLibraryAccountId] = useState<string | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [profileSkin, setProfileSkin] = useState<{ accountId: string; skin: MinecraftSkinPreview | null } | null>(null);
  const [profileSkinLoading, setProfileSkinLoading] = useState(false);
  const [profileSkinError, setProfileSkinError] = useState<string | null>(null);
  const [selectedCape, setSelectedCape] = useState<CapeEntry | null>(null);
  const [localTexture, setLocalTexture] = useState<{ accountId: string; skinId: string; texture: string } | null>(null);
  const [textureError, setTextureError] = useState<string | null>(null);
  const [importPending, setImportPending] = useState<PendingImport | null>(null);
  const [importName, setImportName] = useState("");
  const [importModel, setImportModel] = useState<SkinModel>("auto-detect");
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [menuSkinId, setMenuSkinId] = useState<string | null>(null);
  const previousMenuSkinIdRef = useRef<string | null>(null);
  const skinMenuAnchorRef = useRef<HTMLButtonElement>(null);
  const activeMenuSkinId = menuSkinId ?? previousMenuSkinIdRef.current;
  const [renameSkinId, setRenameSkinId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [removeSkinId, setRemoveSkinId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [skinApplyState, dispatchSkinApply] = useReducer(reduceSkinApplicationState, initialSkinApplicationState);
  const skinApplyInFlightRef = useRef(false);
  const [applicationCooldownManager] = useState(() => new MicrosoftApplicationCooldownManager());
  const [cooldownNow, setCooldownNow] = useState(() => Date.now());
  const applicationCooldown = applicationCooldownManager.snapshot(accountId ?? "", Math.max(cooldownNow, Date.now()));
  const applicationCooldownMessage = applicationCooldown.message === "SKIN_COOLDOWN_WAIT"
    ? t("skins.cooldown.wait", { seconds: Math.ceil(applicationCooldown.remainingMs / 1000) })
    : applicationCooldown.message;

  useEffect(() => {
    onSessionStateChange?.({
      tab,
      view,
      query,
      savedExpanded,
      defaultsExpanded,
      canHibernate: isSkinTabTransitionComplete(tabTransition)
        && !libraryLoading
        && !profileSkinLoading
        && !actionBusy
        && !importing
        && !skinApplyInFlightRef.current
        && importPending === null
        && menuSkinId === null
        && renameSkinId === null
        && removeSkinId === null
        && (tab !== "browse" || browseSessionState.canHibernate),
      browse: {
        ...browseSessionState,
        scrollTop: browseScrollTopRef.current,
        selectedSkin: browsePreviewSelection.selectedSkin,
      },
    });
  }, [
    actionBusy,
    browsePreviewSelection.selectedSkin,
    browseSessionState,
    defaultsExpanded,
    importPending,
    importing,
    libraryLoading,
    menuSkinId,
    onSessionStateChange,
    profileSkinLoading,
    query,
    removeSkinId,
    renameSkinId,
    skinApplyState,
    savedExpanded,
    tab,
    tabTransition,
    view,
  ]);
  useEffect(() => {
    if (previousTabRef.current === tab) return;
    previousTabRef.current = tab;
    setBrowseSessionState((current) => retainMosaicaryBrowseSessionState(current, {
      ...current,
      scrollTop: browseScrollTopRef.current,
    }));
  }, [tab]);
  const handleCapePreviewChange = useCallback((cape: CapeEntry | null) => {
    setSelectedCape(cape);
  }, []);
  const handleBrowseSessionChange = useCallback((state: MosaicaryBrowseSessionState) => {
    setBrowseSessionState((current) => retainMosaicaryBrowseSessionState(current, state));
  }, []);
  const handleBrowseScrollPositionChange = useCallback((scrollTop: number) => {
    browseScrollTopRef.current = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  }, []);
  const handleMicrosoftRateLimit: ObserveMicrosoftRateLimit = useCallback((targetAccountId, retryAfterMs) => {
    if (accountType !== "microsoft" || !targetAccountId) return;
    applicationCooldownManager.noteRateLimit(targetAccountId, retryAfterMs, Date.now());
    setCooldownNow(Date.now());
  }, [accountType, applicationCooldownManager]);
  const accountLabel = activeAccount?.accountType === "offline"
    ? activeAccount.username
    : activeAccount?.accountType === "microsoft"
      ? activeAccount.minecraftProfile?.name ?? activeAccount.displayName
      : t("skins.noActiveProfile");

  const activeTransitionId = tabTransition.targetTab === tab ? tabTransition.transitionId : null;
  const transitionComplete = activeTransitionId !== null && isSkinTabTransitionComplete(tabTransition);
  const tabPanelTransitionLoading = activeTransitionId !== null && !transitionComplete;
  const reportTabDataReady = useCallback(() => {
    if (activeTransitionId !== null) {
      dispatchTabTransition({ type: "dataReady", transitionId: activeTransitionId });
    }
  }, [activeTransitionId]);
  const reportTabPreviewReady = useCallback(() => {
    if (activeTransitionId !== null) {
      dispatchTabTransition({ type: "previewReady", transitionId: activeTransitionId });
    }
  }, [activeTransitionId]);
  const reportTabPreviewPending = useCallback(() => {
    if (activeTransitionId !== null) {
      dispatchTabTransition({ type: "previewPending", transitionId: activeTransitionId });
    }
  }, [activeTransitionId]);

  useEffect(() => {
    if (
      tab === "my-skins"
      && activeTransitionId !== null
      && !libraryLoading
      && !profileSkinLoading
    ) {
      dispatchTabTransition({ type: "dataReady", transitionId: activeTransitionId });
    }
  }, [activeTransitionId, libraryLoading, profileSkinLoading, tab]);

  const handleTabChange = useCallback((nextTab: SkinTab) => {
    if (nextTab === tab) return;
    if (transitionTimerRef.current !== null) {
      window.clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
    const transitionId = ++transitionIdRef.current;
    setTab(nextTab);
    dispatchTabTransition({ type: "begin", tab: nextTab, transitionId });

    const shell = document.querySelector<HTMLElement>(".app-shell");
    const requestedIntensity = shell?.dataset.animationIntensity;
    const animationIntensity: AnimationIntensity = requestedIntensity === "reduced" || requestedIntensity === "off"
      ? requestedIntensity
      : "full";
    const spinnerDurationMs = parseMotionDurationMs(
      window.getComputedStyle(document.documentElement).getPropertyValue("--fable-motion-duration-spinner"),
      900,
    );
    const durationMs = getSkinTabTransitionDurationMs({
      reducedMotion,
      systemReducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      animationIntensity,
      spinnerDurationMs,
    });

    if (durationMs === 0) {
      dispatchTabTransition({ type: "durationElapsed", transitionId });
      return;
    }
    transitionTimerRef.current = window.setTimeout(() => {
      if (transitionIdRef.current !== transitionId) return;
      transitionTimerRef.current = null;
      dispatchTabTransition({ type: "durationElapsed", transitionId });
    }, durationMs);
  }, [reducedMotion, tab]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % SKIN_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + SKIN_TABS.length) % SKIN_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = SKIN_TABS.length - 1;
    else return;

    event.preventDefault();
    tabRefs.current[nextIndex]?.focus();
    handleTabChange(SKIN_TABS[nextIndex].id);
  };

  useEffect(() => () => {
    if (transitionTimerRef.current !== null) window.clearTimeout(transitionTimerRef.current);
  }, []);

  useEffect(() => {
    if (!applicationCooldown.blocked) return;
    const timer = window.setInterval(() => setCooldownNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [accountId, applicationCooldown.blocked, applicationCooldown.deadline]);

  useEffect(() => {
    if (!accountId || !isTauri()) {
      setLibrary(EMPTY_LIBRARY);
      setLibraryAccountId(accountId);
      setLibraryError(accountId ? t("skins.libraryDesktopOnly") : t("skins.selectProfile"));
      setLibraryLoading(false);
      setProfileSkin(null);
      setProfileSkinError(null);
      setProfileSkinLoading(false);
      setLocalTexture(null);
      return;
    }
    let current = true;
    setLibrary(EMPTY_LIBRARY);
    setLibraryAccountId(null);
    setLibraryError(null);
    setLibraryLoading(true);
    setLocalTexture(null);
    setProfileSkin(null);
    setProfileSkinError(null);
    setProfileSkinLoading(accountType === "microsoft");
    setSelectedCape(null);
    setTextureError(null);
    setMenuSkinId(null);
    setRenameSkinId(null);
    setRemoveSkinId(null);
    void invoke<SkinLibrary>("list_skins", { accountId })
      .then((result) => {
        if (current) {
          setLibrary(result);
          setLibraryAccountId(accountId);
        }
      })
      .catch((error: unknown) => {
        if (current) setLibraryError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (current) setLibraryLoading(false);
      });

    if (accountType === "microsoft") {
      void invoke<MinecraftSkinPreview | null>("get_minecraft_profile_skin", { accountId })
        .then((skin) => {
          if (!current) return;
          setProfileSkin({ accountId, skin });
          if (skin) {
            void invoke<SkinLibrary>("list_skins", { accountId })
              .then((updated) => {
                if (current) {
                  setLibrary(updated);
                  setLibraryAccountId(accountId);
                }
              })
              .catch((error: unknown) => {
                if (current) setLibraryError(error instanceof Error ? error.message : String(error));
              });
          }
        })
        .catch((error: unknown) => {
          const rateLimit = parseMinecraftRateLimitError(error);
          if (rateLimit) handleMicrosoftRateLimit(accountId, rateLimit.retryAfterMs);
          if (current) setProfileSkinError(rateLimit ? t("skins.rateLimit") : t("skins.errors.profileRefresh"));
        })
        .finally(() => {
          if (current) setProfileSkinLoading(false);
        });
    }
    return () => {
      current = false;
    };
  }, [accountId, accountType, handleMicrosoftRateLimit]);

  const profileLibrary = libraryAccountId === accountId ? library : EMPTY_LIBRARY;
  const selectedSkin = useMemo(
    () => profileLibrary.skins.find((skin) => skin.id === profileLibrary.selectedSkinId) ?? null,
    [profileLibrary.skins, profileLibrary.selectedSkinId],
  );
  const selectedDefaultSkin = getDefaultSkin(profileLibrary.selectedDefaultSkinId);

  useEffect(() => {
    if (!accountId || !profileLibrary.selectedSkinId || !isTauri()) {
      setLocalTexture(null);
      setTextureError(null);
      return;
    }
    let current = true;
    const selectedId = profileLibrary.selectedSkinId;
    setLocalTexture(null);
    setTextureError(null);
    void invoke<string>("get_skin_texture", { accountId, skinId: selectedId })
      .then((texture) => {
        if (current) setLocalTexture({ accountId, skinId: selectedId, texture });
      })
      .catch((error: unknown) => {
        if (current) setTextureError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      current = false;
    };
  }, [accountId, profileLibrary.selectedSkinId]);

  useEffect(() => {
    const closeOverlays = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (importPending) setImportPending(null);
      else if (renameSkinId) setRenameSkinId(null);
      else if (removeSkinId) setRemoveSkinId(null);
    };
    window.addEventListener("keydown", closeOverlays);
    return () => window.removeEventListener("keydown", closeOverlays);
  }, [importPending, renameSkinId, removeSkinId]);

  const filteredSkins = useMemo(() => filterSkinEntries(profileLibrary.skins, query), [profileLibrary.skins, query]);
  const filteredDefaultSkins = useMemo(() => filterDefaultSkins([...DEFAULT_SKINS], query), [query]);
  const currentProfileSkin = profileSkin?.accountId === accountId ? profileSkin.skin : null;
  const selectedSkinIdentity = selectedSkin
    ? `saved:${selectedSkin.id}:${selectedSkin.model}`
    : selectedDefaultSkin
      ? `default:${selectedDefaultSkin.id}`
      : null;
  const currentSkinSelectionKey = accountId && selectedSkinIdentity
    ? `${accountId}:${selectedSkinIdentity}`
    : null;
  const activeOfflineSkin = profileLibrary.skins.find((skin) => skin.id === profileLibrary.activeOfflineSkinId);
  const activeSkinIdentity = accountType === "offline"
    ? profileLibrary.activeOfflineSkinId
      ? `saved:${profileLibrary.activeOfflineSkinId}:${activeOfflineSkin?.model ?? "auto-detect"}`
      : profileLibrary.activeOfflineDefaultSkinId
        ? `default:${profileLibrary.activeOfflineDefaultSkinId}`
        : null
    : currentProfileSkin?.defaultSkinId
      ? `default:${currentProfileSkin.defaultSkinId}`
      : currentProfileSkin?.savedSkinId
        ? `saved:${currentProfileSkin.savedSkinId}:${currentProfileSkin.model}`
        : null;
  const activeSkinKey = accountId && activeSkinIdentity ? `${accountId}:${activeSkinIdentity}` : null;
  const skinIsApplied = Boolean(currentSkinSelectionKey && currentSkinSelectionKey === activeSkinKey);
  const skinApplyMode = getSkinApplicationMode(activeAccount, isTauri());
  const skinApplicationStateMatches = skinApplyState.selectionKey === currentSkinSelectionKey;
  const skinApplicationPhase = skinApplicationStateMatches ? skinApplyState.phase : "idle";
  const skinApplyButtonLabel = accountType === "microsoft" && applicationCooldownMessage
    ? applicationCooldownMessage
    : skinApplicationPhase === "applying"
      ? t("skins.apply.applying")
      : skinIsApplied || skinApplicationPhase === "applied"
        ? t("skins.apply.applied")
        : skinApplicationPhase === "failed"
          ? t("skins.apply.retry")
          : !accountId
            ? t("skins.apply.selectAccount")
            : !currentSkinSelectionKey
              ? t("skins.apply.selectSkin")
            : skinApplyMode === "unavailable"
              ? !isTauri() ? t("skins.apply.openDesktop") : activeAccount?.accountType === "microsoft" ? t("skins.apply.signIn") : t("skins.apply.unavailable")
              : t("skins.apply.action");
  const skinApplyButtonDisabled = !currentSkinSelectionKey
    || libraryLoading
    || skinApplicationPhase === "applying"
    || skinApplicationPhase === "applied"
    || skinIsApplied
    || (accountType === "microsoft" && applicationCooldown.blocked)
    || skinApplyMode === "unavailable";
  useEffect(() => {
    dispatchSkinApply({ type: "select", selectionKey: currentSkinSelectionKey });
  }, [currentSkinSelectionKey]);
  const currentTexture = selectedSkin && localTexture?.accountId === accountId && localTexture.skinId === selectedSkin.id
    ? localTexture.texture
    : selectedDefaultSkin?.textureUrl ?? (!selectedSkin && currentProfileSkin
      ? currentProfileSkin.textureDataUrl
      : null);
  const currentModel = selectedSkin?.model ?? selectedDefaultSkin?.model ?? currentProfileSkin?.model ?? "classic";
  const stageImportPreview = (selected: SkinFilePreview) => {
    setImportName(selected.suggestedName || "Imported skin");
    setImportModel("auto-detect");
    setImportPending(selected);
  };

  const beginImport = async () => {
    if (!accountId) {
      setLibraryError(t("skins.errors.selectProfileImport"));
      return;
    }
    if (!isTauri()) {
      setLibraryError(t("skins.errors.importDesktopOnly"));
      return;
    }
    setImportError(null);
    setImportPending(null);
    setImporting(true);
    try {
      const selected = await invoke<SkinFilePreview | null>("pick_skin_file");
      if (selected) stageImportPreview(selected);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  };

  const stageDroppedSkin = async (path: string) => {
    if (!accountId || !isTauri() || importing) return;
    setImporting(true);
    setImportError(null);
    setImportPending(null);
    try {
      const selected = await invoke<SkinFilePreview>("prepare_skin_import_path", { path });
      stageImportPreview(selected);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : t("skins.errors.droppedPng"));
    } finally {
      setImporting(false);
    }
  };

  useEffect(() => {
    if (tab !== "my-skins" || !savedExpanded || !isTauri()) {
      setSkinDropActive(false);
      return;
    }
    let active = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent((event) => {
      if (!active) return;
      if (event.payload.type === "enter" || event.payload.type === "over") setSkinDropActive(true);
      if (event.payload.type === "leave") setSkinDropActive(false);
      if (event.payload.type === "drop") {
        setSkinDropActive(false);
        if (event.payload.paths.length !== 1) {
          setImportError(t("skins.errors.onePng"));
          return;
        }
        void stageDroppedSkin(event.payload.paths[0]);
      }
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch((error: unknown) => {
      if (active) setImportError(error instanceof Error ? error.message : t("skins.errors.dragDrop"));
    });
    return () => {
      active = false;
      setSkinDropActive(false);
      unlisten?.();
    };
  }, [accountId, savedExpanded, tab]);

  const confirmImport = async () => {
    if (!accountId || !importPending) return;
    setImporting(true);
    setImportError(null);
    try {
      const result = await invoke<SkinLibrary>("import_skin", {
        accountId,
        importToken: importPending.importToken,
        name: importName,
        model: importModel,
      });
      setLibrary(result);
      setLibraryAccountId(accountId);
      setImportPending(null);
      setQuery("");
      onSkinSelectionChange();
      onShowToast("Skin imported and selected for preview.");
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  };

  const selectSkin = async (skinId: string | null) => {
    if (!accountId || !isTauri()) return;
    setMenuSkinId(null);
    setActionError(null);
    try {
      const result = await invoke<SkinLibrary>("select_skin", { accountId, skinId });
      setLibrary(result);
      setLibraryAccountId(accountId);
      onSkinSelectionChange();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const updateSavedSkinModel = async (skinId: string, model: "classic" | "slim"): Promise<boolean> => {
    if (!accountId || !isTauri()) {
      setActionError(t("skins.errors.modelDesktopOnly"));
      return false;
    }
    const targetAccountId = accountId;
    setActionBusy(true);
    setActionError(null);
    try {
      const updated = await invoke<SkinLibrary>("set_skin_model", { accountId: targetAccountId, skinId, model });
      if (activeAccountIdRef.current !== targetAccountId) return false;
      setLibrary(updated);
      setLibraryAccountId(targetAccountId);
      onSkinSelectionChange();
      return true;
    } catch (error) {
      if (activeAccountIdRef.current === targetAccountId) {
        setActionError(t("skins.errors.modelUpdate"));
      }
      return false;
    } finally {
      setActionBusy(false);
    }
  };
  const updateSavedSkinModelRef = useRef(updateSavedSkinModel);
  updateSavedSkinModelRef.current = updateSavedSkinModel;
  const stableUpdateSavedSkinModel = useCallback(
    (skinId: string, model: "classic" | "slim") => updateSavedSkinModelRef.current(skinId, model),
    [],
  );
  const onSignInRef = useRef(onSignIn);
  onSignInRef.current = onSignIn;
  const stableSignIn = useCallback(() => onSignInRef.current(), []);

  const runMicrosoftApplication: RunMicrosoftApplication = async (targetAccountId, request) => {
    const startedAt = Date.now();
    if (!applicationCooldownManager.tryBegin(targetAccountId, startedAt)) {
      throw new Error(applicationCooldownMessage ?? t("skins.cooldown.inProgress"));
    }
    setCooldownNow(startedAt);
    try {
      const result = await request();
      applicationCooldownManager.complete(targetAccountId, { kind: "success" }, Date.now());
      return result;
    } catch (error) {
      const rateLimit = parseMinecraftRateLimitError(error);
      applicationCooldownManager.complete(targetAccountId, rateLimit
        ? { kind: "rate-limited", retryAfterMs: rateLimit.retryAfterMs }
        : { kind: "failure" }, Date.now());
      throw rateLimit ? new Error(t("skins.rateLimit")) : error;
    } finally {
      setCooldownNow(Date.now());
    }
  };

  const applyMinecraftSkin = async (target: { accountId: string; skinId: string }) => {
    if (
      activeAccount?.accountType !== "microsoft"
      || !activeAccount.minecraftProfile
      || activeAccount.requiresReauthentication
      || activeAccount.id !== target.accountId
      || activeAccountIdRef.current !== target.accountId
      || !isTauri()
    ) {
      throw new Error("Sign in again with a Microsoft account that owns a Minecraft Java profile.");
    }
    const skin = await runMicrosoftApplication(target.accountId, () =>
      invoke<MinecraftSkinPreview>("apply_minecraft_skin", target));
    if (activeAccountIdRef.current !== target.accountId) return skin;
    setProfileSkin({ accountId: target.accountId, skin });
    setProfileSkinError(null);
    onSkinSelectionChange();
    onShowToast("Minecraft confirmed the active account skin.");
    void invoke<SkinLibrary>("list_skins", { accountId: target.accountId })
      .then((updatedLibrary) => {
        if (activeAccountIdRef.current === target.accountId) {
          setLibrary(updatedLibrary);
          setLibraryAccountId(target.accountId);
        }
      })
      .catch((error: unknown) => {
        if (activeAccountIdRef.current === target.accountId) {
          setLibraryError(error instanceof Error ? error.message : String(error));
        }
      });
    return skin;
  };

  const applyMinecraftDefaultSkin = async (target: { accountId: string; defaultSkinId: string }) => {
    if (
      activeAccount?.accountType !== "microsoft"
      || !activeAccount.minecraftProfile
      || activeAccount.requiresReauthentication
      || activeAccount.id !== target.accountId
      || activeAccountIdRef.current !== target.accountId
      || !isTauri()
    ) {
      throw new Error("Sign in again with a Microsoft account that owns a Minecraft Java profile.");
    }
    const skin = await runMicrosoftApplication(target.accountId, () =>
      invoke<MinecraftSkinPreview>("apply_minecraft_default_skin", target));
    if (activeAccountIdRef.current !== target.accountId) return skin;
    setProfileSkin({ accountId: target.accountId, skin });
    setProfileSkinError(null);
    onSkinSelectionChange();
    onShowToast("Minecraft confirmed the active account skin.");
    void invoke<SkinLibrary>("list_skins", { accountId: target.accountId })
      .then((updatedLibrary) => {
        if (activeAccountIdRef.current === target.accountId) {
          setLibrary(updatedLibrary);
          setLibraryAccountId(target.accountId);
        }
      })
      .catch((error: unknown) => {
        if (activeAccountIdRef.current === target.accountId) {
          setLibraryError(error instanceof Error ? error.message : String(error));
        }
      });
    return skin;
  };

  const applyOfflineSkin = async (
    targetAccountId: string,
    skinId: string | null,
    defaultSkinId: string | null,
  ) => {
    if (activeAccount?.accountType !== "offline" || activeAccountIdRef.current !== targetAccountId || !isTauri()) {
      throw new Error("Select this Offline account in Fable Launcher to apply its local skin.");
    }
    const updated = await invoke<SkinLibrary>("apply_offline_skin", {
      accountId: targetAccountId,
      skinId,
      defaultSkinId,
    });
    if (!isOfflineSkinConfirmed(updated, skinId, defaultSkinId)) {
      throw new Error("Fable did not confirm the requested Offline skin as active. Try applying it again.");
    }
    if (activeAccountIdRef.current !== targetAccountId) {
      throw new Error("The active account changed before the local skin could be applied.");
    }
    setLibrary(updated);
    setLibraryAccountId(targetAccountId);
    onSkinSelectionChange();
    onShowToast("Skin is set for the next Fable-managed launch. Restart Minecraft if it is already running; other players may not see it.");
    return updated;
  };

  const applyBrowseSkin = (skin: SkinEntry) => applyMinecraftSkin({
    accountId: activeAccount?.id ?? "",
    skinId: skin.id,
  });

  const applyBrowseSkinForAccount = async (skin: SkinEntry) => {
    if (activeAccount?.accountType !== "offline") return applyBrowseSkin(skin);
    const updated = await applyOfflineSkin(activeAccount.id, skin.id, null);
    return { savedSkinId: skin.id, model: updated.skins.find((entry) => entry.id === skin.id)?.model ?? skin.model };
  };
  const applyBrowseSkinForAccountRef = useRef(applyBrowseSkinForAccount);
  applyBrowseSkinForAccountRef.current = applyBrowseSkinForAccount;
  const stableApplyBrowseSkinForAccount = useCallback(
    (skin: SkinEntry) => applyBrowseSkinForAccountRef.current(skin),
    [],
  );

  const applySelectedLibrarySkin = async () => {
    if (!accountId || !currentSkinSelectionKey || (!selectedSkin && !selectedDefaultSkin) || skinApplyInFlightRef.current) return;
    const targetAccountId = accountId;
    const selectionKey = currentSkinSelectionKey;
    skinApplyInFlightRef.current = true;
    dispatchSkinApply({ type: "start", selectionKey });
    setActionError(null);
    try {
      if (accountType === "offline") {
        await applyOfflineSkin(targetAccountId, selectedSkin?.id ?? null, selectedDefaultSkin?.id ?? null);
      } else if (selectedSkin) {
        await applyMinecraftSkin({ accountId: targetAccountId, skinId: selectedSkin.id });
      } else if (selectedDefaultSkin) {
        await applyMinecraftDefaultSkin({ accountId: targetAccountId, defaultSkinId: selectedDefaultSkin.id });
      }
      if (activeAccountIdRef.current === targetAccountId) {
        dispatchSkinApply({ type: "success", selectionKey, skinId: selectedSkinIdentity ?? "" });
      }
    } catch (error) {
      if (activeAccountIdRef.current === targetAccountId) {
        dispatchSkinApply({
          type: "failure",
          selectionKey,
          error: t("skins.errors.applySkin"),
        });
      }
    } finally {
      skinApplyInFlightRef.current = false;
    }
  };

  const saveBrowseSkin = async (selection: BrowseSkinSelection, model: SkinModel) => {
    if (!accountId || !isTauri()) throw new Error("Select a profile in the Fable Launcher desktop app to save this skin.");
    const name = selection.kind === "mosaicary"
      ? limitedSkinName(selection.skin.name, t("skins.fallbackName"))
      : limitedSkinName(`${selection.lookup.username} ${t("skins.fallbackName")}`, t("skins.fallbackName"));
    const attribution: SkinAttribution | null = selection.kind === "mosaicary"
      ? {
        provider: "mosaicary",
        name: selection.skin.author?.name ?? selection.skin.publisher?.name ?? null,
        author: selection.skin.author?.name ?? null,
        publisher: selection.skin.publisher?.name ?? null,
        page: selection.skin.page,
        license: selection.skin.license,
      }
      : null;
    const result = await invoke<SkinLibrary>("import_skin", {
      accountId,
      importToken: selection.preview.importToken,
      name,
      model,
      attribution,
      selectAfterImport: false,
    });
    setLibrary(result);
    setLibraryAccountId(accountId);
    const entry = result.skins.find((skin) => skin.id === result.lastImportedSkinId);
    if (!entry) throw new Error("The imported skin was not returned by the skin library.");
    onShowToast(`“${entry.name}” was added to Saved Skins.`);
    return entry;
  };
  const saveBrowseSkinRef = useRef(saveBrowseSkin);
  saveBrowseSkinRef.current = saveBrowseSkin;
  const stableSaveBrowseSkin = useCallback(
    (selection: BrowseSkinSelection, model: SkinModel) => saveBrowseSkinRef.current(selection, model),
    [],
  );

  const selectDefaultSkin = async (skinId: string) => {
    if (!accountId) {
      setActionError(t("skins.errors.selectProfileDefault"));
      return;
    }
    if (!isTauri()) {
      setActionError(t("skins.errors.defaultDesktopOnly"));
      return;
    }
    setActionError(null);
    try {
      const result = await invoke<SkinLibrary>("select_default_skin", { accountId, skinId });
      setLibrary(result);
      setLibraryAccountId(accountId);
      onSkinSelectionChange();
      onShowToast("Default skin selected for this profile.");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const saveRename = async () => {
    if (!accountId || !renameSkinId || !isTauri()) return;
    setActionBusy(true);
    setRenameError(null);
    try {
      const result = await invoke<SkinLibrary>("rename_skin", {
        accountId,
        skinId: renameSkinId,
        name: renameValue,
      });
      setLibrary(result);
      setLibraryAccountId(accountId);
      setRenameSkinId(null);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionBusy(false);
    }
  };

  const confirmRemove = async () => {
    if (!accountId || !removeSkinId || !isTauri()) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const result = await invoke<SkinLibrary>("remove_skin", { accountId, skinId: removeSkinId });
      setLibrary(result);
      setLibraryAccountId(accountId);
      setRemoveSkinId(null);
      setMenuSkinId(null);
      onSkinSelectionChange();
      onShowToast("Skin removed from this profile's library.");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionBusy(false);
    }
  };

  const startRename = (skinId: string) => {
    const skin = profileLibrary.skins.find((entry) => entry.id === skinId);
    if (!skin) return;
    setRenameSkinId(skin.id);
    setRenameValue(skin.name);
    setRenameError(null);
    setMenuSkinId(null);
  };

  const currentSkinSavedInLibrary = Boolean(
    currentProfileSkin?.savedSkinId
    && profileLibrary.skins.some((skin) => skin.id === currentProfileSkin.savedSkinId),
  );
  const showUnlistedCurrentSkin = currentProfileSkin && !currentSkinSavedInLibrary
    && (!query.trim() || `current ${accountLabel}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const toggleSkinMenu = (event: ReactMouseEvent<HTMLButtonElement>, skinId: string) => {
    if (menuSkinId === skinId) {
      setMenuSkinId(null);
      return;
    }
    skinMenuAnchorRef.current = event.currentTarget;
    previousMenuSkinIdRef.current = skinId;
    setMenuSkinId(skinId);
  };

  return (
    <div className="page-container skins-page">
      <header className="skins-heading">
        <div className="skins-heading-copy">
          <div className="skins-heading-title-row">
            <h2>{t("skins.title")}</h2>
            {tab === "browse" ? (
              <div className="skins-heading-brand" aria-label={t("skins.mosaicaryAria")}>
                <span className="skins-heading-brand-name">Mosaicary</span>
                <span className="skins-heading-brand-powered">{t("skins.poweredBy")}</span>
              </div>
            ) : null}
          </div>
          <p>{t("skins.description")}</p>
        </div>
      </header>

      <nav className="skins-tabs" role="tablist" aria-label={t("skins.sectionsAria")}>
        {SKIN_TABS.map(({ id }, index) => (
          <button
            key={id}
            ref={(element) => { tabRefs.current[index] = element; }}
            type="button"
            role="tab"
            id={`skins-tab-${id}`}
            aria-controls={`skins-tabpanel-${id}`}
            className={`skins-tab${tab === id ? " active" : ""}`}
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => handleTabChange(id)}
            onKeyDown={(event) => handleTabKeyDown(event, index)}
          >
            {t(`skins.tabs.${id}`)}
          </button>
        ))}
      </nav>

      <div
        id={`skins-tabpanel-${tab}`}
        role="tabpanel"
        aria-labelledby={`skins-tab-${tab}`}
        tabIndex={0}
        className="skins-tab-content"
      >
        <div className="skins-workspace">
          <SkinPreview
            textureDataUrl={tab === "browse" && browsePreviewDescriptor ? browsePreviewDescriptor.textureDataUrl : currentTexture}
            capeTextureDataUrl={tab === "capes" ? selectedCape?.textureDataUrl ?? null : null}
            model={tab === "browse" && browsePreviewDescriptor ? browsePreviewDescriptor.model : currentModel}
            reducedMotion={reducedMotion}
            modelEditName={tab === "browse" && browsePreviewDescriptor ? browsePreviewDescriptor.modelEditName : selectedSkin?.name ?? null}
            onModelChange={tab === "browse" && browsePreviewDescriptor
              ? browsePreviewDescriptor.onModelChange
              : selectedSkin ? (model) => updateSavedSkinModel(selectedSkin.id, model) : undefined}
            showCapeControls={tab === "capes"}
            browsePreview={tab === "browse"}
            browseDetails={tab === "browse" ? browsePreviewDescriptor?.details : undefined}
            onPreviewPending={reportTabPreviewPending}
            onPreviewReady={reportTabPreviewReady}
          />
        {tab === "browse" ? (
          <MosaicaryBrowser
            activeAccount={activeAccount}
            activeMinecraftSkin={currentProfileSkin}
            activeLocalSkinId={accountType === "offline" ? profileLibrary.activeOfflineSkinId ?? null : null}
            activeSkinLoading={profileSkinLoading || (accountType === "offline" && libraryLoading)}
            savedSkins={profileLibrary.skins}
            fallbackTextureDataUrl={currentTexture}
            fallbackModel={currentModel}
            browsePreviewSelection={browsePreviewSelection}
            onBrowsePreviewSelectionChange={setBrowsePreviewSelection}
            initialBrowseState={browseSessionState}
            onBrowseSessionChange={handleBrowseSessionChange}
            onBrowseScrollPositionChange={handleBrowseScrollPositionChange}
            onPreviewDescriptorChange={setBrowsePreviewDescriptor}
            applicationCooldown={applicationCooldown}
            onMicrosoftRateLimit={handleMicrosoftRateLimit}
            onSavedSkinModelChange={stableUpdateSavedSkinModel}
            onSave={stableSaveBrowseSkin}
            onApply={stableApplyBrowseSkinForAccount}
            onSignIn={stableSignIn}
            onInitialLoadSettled={reportTabDataReady}
            transitionLoading={tabPanelTransitionLoading}
          />
        ) : tab === "my-skins" ? (
          <div className="skins-library-column">
            <section className={`skin-library-panel${tabPanelTransitionLoading ? "" : " skins-panel-reveal"}`} aria-label={t("skins.libraryAria")}>
              {tabPanelTransitionLoading ? (
                <div className="skin-library-loading" role="status" aria-live="polite">
                  <span className="skin-loading-block" aria-hidden="true" />
                  <span>{t("skins.loading")}</span>
                </div>
              ) : (
                <>
              <div className="skin-library-tools">
                <label className="skin-search">
                  <Search size={17} aria-hidden="true" />
                  <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("skins.searchPlaceholder")} aria-label={t("skins.searchAria")} />
                </label>
                <div className="skin-view-switch" role="group" aria-label={t("skins.libraryViewAria")}>
                  <button type="button" className={view === "grid" ? "active" : ""} onClick={() => setView("grid")} aria-label={t("skins.gridView")} aria-pressed={view === "grid"} title={t("skins.gridView")}><Grid2X2 size={18} /></button>
                  <button type="button" className={view === "list" ? "active" : ""} onClick={() => setView("list")} aria-label={t("skins.listView")} aria-pressed={view === "list"} title={t("skins.listView")}><List size={18} /></button>
                </div>
                <div className="skin-apply-controls">
                  <Button type="button" variant={skinIsApplied || skinApplicationPhase === "applied" ? "secondary" : "primary"} disabled={skinApplyButtonDisabled} onClick={() => void applySelectedLibrarySkin()} aria-label={skinApplyButtonLabel}>{skinApplyButtonLabel}</Button>
                </div>
              </div>

              {libraryError ? <p className="skin-inline-message error" role="alert">{libraryError}</p> : null}
              {importError && !importPending ? <p className="skin-inline-message error" role="alert">{importError}</p> : null}
              {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
              {profileSkinError ? <p className="skin-inline-message" role="status">{t("skins.accountUnavailable")}: {profileSkinError}</p> : null}
              {textureError ? <p className="skin-inline-message" role="alert">{textureError}</p> : null}
              {skinApplicationStateMatches && skinApplyState.error ? <p className="skin-inline-message error" role="alert">{skinApplyState.error}</p> : null}

              {libraryLoading ? (
                <div className="skin-library-loading" role="status" aria-live="polite"><span className="skin-loading-block" /><span>{t("skins.loading")}</span></div>
              ) : (
                <div className="skin-collections-scroll" onScroll={() => setMenuSkinId(null)}>
                  <section className="skin-collection-section">
                    <h3 className="skin-section-heading">
                      <button id="saved-skins-toggle" type="button" className="skin-section-toggle" aria-expanded={savedExpanded} aria-controls="saved-skins-content" onClick={() => { const next = !savedExpanded; setSavedExpanded(next); writeExpandedPreference(SAVED_SKINS_EXPANDED_KEY, next); }}>
                        <span>{t("skins.savedSkins")}</span><span className="skin-section-count">{profileLibrary.skins.length}</span><ChevronDown size={17} aria-hidden="true" />
                      </button>
                    </h3>
                    <div id="saved-skins-content" className={`skin-section-content${savedExpanded ? " expanded" : ""}`} aria-hidden={!savedExpanded} inert={!savedExpanded}>
                      <div className={`skin-section-content-inner skin-card-grid ${view === "list" ? "list-view" : ""}${skinDropActive ? " drop-active" : ""}`}>
                        <button type="button" className="skin-import-tile" onClick={() => void beginImport()} disabled={importing || libraryLoading}>
                          <span className="skin-import-icon"><Plus size={20} aria-hidden="true" /></span>
                          <span className="skin-import-copy">
                            <span className="skin-import-title">{t("skins.addSkin")}</span>
                          </span>
                        </button>
                        {showUnlistedCurrentSkin ? (
                          <SkinLibraryCard name={t("skins.currentSkin")} model={currentProfileSkin.model} label={t("skins.currentMinecraftSkin")} selectLabel={t("skins.previewCurrent")} active selected={!profileLibrary.selectedSkinId && !profileLibrary.selectedDefaultSkinId} onSelect={() => void selectSkin(null)} textureDataUrl={currentProfileSkin.textureDataUrl} fallbackDataUrl={currentProfileSkin.thumbnailDataUrl} />
                        ) : null}
                        {filteredSkins.map((skin) => (
                          <SkinLibraryCard key={skin.id} name={skin.name} model={skin.model} label={skin.name} selectLabel={t("skins.previewSaved", { name: skin.name, model: getSkinModelLabel(skin.model) })} selected={profileLibrary.selectedSkinId === skin.id} active={accountType === "offline" ? profileLibrary.activeOfflineSkinId === skin.id : currentProfileSkin?.savedSkinId === skin.id} onSelect={() => void selectSkin(skin.id)} accountId={accountId ?? undefined} skinId={skin.id} fallbackDataUrl={skin.thumbnailDataUrl} menuExpanded={menuSkinId === skin.id} onMenuToggle={(event) => toggleSkinMenu(event, skin.id)} />
                        ))}
                        {!profileLibrary.skins.length && !showUnlistedCurrentSkin ? (
                          <div className="skin-empty-state"><Shirt size={25} aria-hidden="true" /><p>{t("skins.noSaved")}</p><span>{t("skins.noSavedHelp")}</span></div>
                        ) : filteredSkins.length === 0 && !showUnlistedCurrentSkin && query.trim() ? <p className="skin-search-empty">{t("skins.noSavedMatch", { query: query.trim() })}</p> : null}
                      </div>
                    </div>
                  </section>

                  <section className="skin-collection-section">
                    <h3 className="skin-section-heading">
                      <button id="default-skins-toggle" type="button" className="skin-section-toggle" aria-expanded={defaultsExpanded} aria-controls="default-skins-content" onClick={() => { const next = !defaultsExpanded; setDefaultsExpanded(next); writeExpandedPreference(DEFAULT_SKINS_EXPANDED_KEY, next); }}>
                        <span>{t("skins.defaultSkins")}</span><span className="skin-section-count">{DEFAULT_SKINS.length}</span><ChevronDown size={17} aria-hidden="true" />
                      </button>
                    </h3>
                    <div id="default-skins-content" className={`skin-section-content${defaultsExpanded ? " expanded" : ""}`} aria-hidden={!defaultsExpanded} inert={!defaultsExpanded}>
                      <div className={`skin-section-content-inner skin-card-grid ${view === "list" ? "list-view" : ""}`}>
                        {filteredDefaultSkins.map((skin) => (
                          <SkinLibraryCard key={skin.id} name={skin.name} model={skin.model} label={skin.name} selectLabel={t("skins.useDefaultAria", { name: skin.name })} selected={profileLibrary.selectedDefaultSkinId === skin.id} active={accountType === "offline" ? profileLibrary.activeOfflineDefaultSkinId === skin.id : currentProfileSkin?.defaultSkinId === skin.id} onSelect={() => void selectDefaultSkin(skin.id)} textureDataUrl={skin.textureUrl} />
                        ))}
                        {filteredDefaultSkins.length === 0 ? <p className="skin-search-empty">{t("skins.noDefaultMatch", { query: query.trim() })}</p> : null}
                      </div>
                    </div>
                  </section>
                </div>
              )}

              <p className="skin-runtime-note"><Info size={14} aria-hidden="true" />{t("skins.runtimeNote")}</p>
                </>
              )}
            </section>
          </div>
        ) : (
          <CapeLibrarySection
            activeAccount={activeAccount}
            applicationCooldown={applicationCooldown}
            onMicrosoftRateLimit={handleMicrosoftRateLimit}
            runMicrosoftApplication={runMicrosoftApplication}
            onCapePreviewChange={handleCapePreviewChange}
            onSignIn={onSignIn}
            onInitialLoadSettled={reportTabDataReady}
            transitionLoading={tabPanelTransitionLoading}
          />
        )}
        </div>
      </div>

      {activeMenuSkinId ? <AnchoredPopover
        anchorRef={skinMenuAnchorRef}
        open={menuSkinId !== null}
        onClose={() => setMenuSkinId(null)}
        onEscape={() => { setMenuSkinId(null); skinMenuAnchorRef.current?.focus(); }}
        align="end"
        className="skin-card-menu skin-card-menu-portal"
        role="menu"
        ariaLabel={t("skins.actionsAria", { name: profileLibrary.skins.find((skin) => skin.id === activeMenuSkinId)?.name ?? t("skins.fallbackName") })}
      >
          <button autoFocus type="button" role="menuitem" onClick={() => startRename(activeMenuSkinId)}>{t("skins.rename")}</button>
          <button type="button" role="menuitem" className="danger" onClick={() => { setRemoveSkinId(activeMenuSkinId); setActionError(null); setMenuSkinId(null); }}>{t("skins.remove")}</button>
      </AnchoredPopover> : null}

      <Modal
        isOpen={importPending !== null}
        title={t("skins.import.title")}
        titleIcon={<Upload size={17} />}
        onClose={() => { if (!importing) { setImportPending(null); setImportError(null); } }}
        className="skin-dialog"
      >
        {importPending ? (
          <div className="skin-import-form">
            <div className="skin-import-preview">
              <img src={importPending.thumbnailDataUrl} alt={t("skins.import.previewAria")} />
              <span>{t("skins.import.validated")}</span>
            </div>
            <label>
              {t("skins.import.skinName")}
              <input autoFocus value={importName} maxLength={40} onChange={(event) => setImportName(event.target.value)} />
            </label>
            <label>
              {t("skins.import.armModel")}
              <AnchoredSelect ariaLabel={t("skins.import.armModel")} value={importModel} onValueChange={(value) => setImportModel(value as SkinModel)} options={[
                { value: "classic", label: t("skins.import.classicArms") },
                { value: "slim", label: t("skins.import.slimArms") },
                { value: "auto-detect", label: t("skins.import.autoDetect") },
              ]} />
            </label>
            {importError ? <p className="skin-inline-message error" role="alert">{importError}</p> : null}
            <div className="modal-actions">
              <Button type="button" variant="ghost" onClick={() => { setImportPending(null); setImportError(null); }} disabled={importing}>{t("skins.cancel")}</Button>
              <Button type="button" onClick={() => void confirmImport()} disabled={importing || !importName.trim()}>
                {importing ? t("skins.import.importing") : t("skins.import.action")}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        isOpen={renameSkinId !== null}
        title={t("skins.renameTitle")}
        onClose={() => { if (!actionBusy) setRenameSkinId(null); }}
        className="skin-dialog"
      >
        <div className="skin-import-form">
          <label>
            {t("skins.import.skinName")}
            <input autoFocus value={renameValue} maxLength={40} onChange={(event) => setRenameValue(event.target.value)} />
          </label>
          {renameError ? <p className="skin-inline-message error" role="alert">{renameError}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setRenameSkinId(null)} disabled={actionBusy}>{t("skins.cancel")}</Button>
            <Button type="button" onClick={() => void saveRename()} disabled={actionBusy || !renameValue.trim()}>
              {actionBusy ? t("skins.saving") : t("skins.saveName")}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={removeSkinId !== null}
        title={t("skins.removeTitle")}
        titleIcon={<Trash2 size={17} />}
        onClose={() => { if (!actionBusy) setRemoveSkinId(null); }}
        className="skin-dialog"
      >
        <p>{t("skins.removeDescription")}</p>
        {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setRemoveSkinId(null)} disabled={actionBusy}>{t("skins.cancel")}</Button>
          <Button type="button" variant="danger" onClick={() => void confirmRemove()} disabled={actionBusy}>
            {actionBusy ? t("skins.removing") : t("skins.removeSkin")}
          </Button>
        </div>
      </Modal>

    </div>
  );
}
