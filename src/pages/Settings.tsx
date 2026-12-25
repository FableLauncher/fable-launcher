// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Bell,
  Blocks,
  Check,
  ChevronRight,
  CircleHelp,
  Cpu,
  Download,
  ExternalLink,
  Gamepad2,
  HardDrive,
  Info,
  Palette,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AnchoredPopover } from "../components/ui/AnchoredPopover";
import { AnchoredSelect } from "../components/ui/AnchoredSelect";
import { Button } from "../components/ui/Button";
import { Toggle } from "../components/ui/Toggle";
import { claimEscapeKeydown } from "../components/ui/escape";
import { confirmAction } from "../components/ui/confirm";
import { JavaManager } from "../components/settings/JavaManager";
import { InstanceIconImage } from "../components/instances/InstanceIconImage";
import { Modal } from "../components/ui/Modal";
import { LANGUAGE_OPTIONS } from "../i18n";
import fableLogoUrl from "../../src-tauri/icons/128x128.png";
import { APP_VERSION } from "../config/appVersion.ts";
import { applyAppearancePreset, DEFAULT_LAUNCHER_PREFERENCES, validateAppearancePreferences, validateMemoryDefaults, type LauncherPreferences } from "../features/settings/preferences";
import { formatStorageBytes, sortStorageInstances, type StorageSortDirection, type StorageSortField } from "../features/settings/storage";
import type { InnoUpdateProgress } from "../features/updates/inno";
import type { JavaRuntime, JavaSource, LauncherConfig, MinecraftVersion, StorageInstance, StorageReport, SystemMemory } from "../types/instance";

interface ApplicationInfo {
  osVersion: string;
  architecture: string;
}

type SettingsCategory =
  | "Minecraft"
  | "Java & Memory"
  | "Downloads"
  | "Storage"
  | "Appearance"
  | "Application Behavior"
  | "Notifications"
  | "Privacy & Security"
  | "About";

export interface SettingsSessionState {
  category: SettingsCategory;
  search: string;
  scrollTop: number;
  canHibernate: boolean;
}

export interface SettingsDraft {
  preferences: LauncherPreferences;
  preferredMinecraftVersion: string;
  preferredJavaPath: string;
  preferredJavaSource: JavaSource;
}

interface SettingsProps {
  isOpen: boolean;
  preferences: LauncherPreferences;
  initialSessionState?: SettingsSessionState;
  onSessionStateChange?: (state: SettingsSessionState) => void;
  innoUpdate: InnoUpdateProgress;
  onCheckInnoUpdates: () => Promise<InnoUpdateProgress>;
  onPreviewAppearance: (preferences: LauncherPreferences) => void;
  onDiscardAppearancePreview: () => void;
  onClose: () => void;
  onSave: (draft: SettingsDraft) => Promise<LauncherPreferences>;
  onTrayHibernationChange: (enabled: boolean) => Promise<boolean>;
  onShowToast: (message: string) => void;
  onDeleteInstance: (id: string) => Promise<void>;
}

interface LocalizedSettingsMessage {
  key: string;
  values?: Record<string, string | number>;
}

const categories: { name: SettingsCategory; icon: typeof Blocks }[] = [
  { name: "Minecraft", icon: Blocks },
  { name: "Java & Memory", icon: Cpu },
  { name: "Downloads", icon: Download },
  { name: "Storage", icon: HardDrive },
  { name: "Appearance", icon: Palette },
  { name: "Application Behavior", icon: Gamepad2 },
  { name: "Notifications", icon: Bell },
  { name: "Privacy & Security", icon: ShieldCheck },
  { name: "About", icon: Info },
];

const searchableSettings: { id: string; category: SettingsCategory; termsKey: string; targetId: string }[] = [
  { id: "preferredMinecraftRelease", category: "Minecraft", termsKey: "searchTerms.preferredMinecraftRelease", targetId: "settings-target-preferredMinecraftRelease" },
  { id: "defaultInstanceDirectory", category: "Minecraft", termsKey: "searchTerms.defaultInstanceDirectory", targetId: "settings-target-defaultInstanceDirectory" },
  { id: "preferredJavaRuntime", category: "Java & Memory", termsKey: "searchTerms.preferredJavaRuntime", targetId: "settings-target-preferredJavaRuntime" },
  { id: "defaultMemoryAllocation", category: "Java & Memory", termsKey: "searchTerms.defaultMemoryAllocation", targetId: "settings-target-defaultMemoryAllocation" },
  { id: "concurrentDownloads", category: "Downloads", termsKey: "searchTerms.concurrentDownloads", targetId: "settings-target-concurrentDownloads" },
  { id: "deviceStorage", category: "Storage", termsKey: "searchTerms.deviceStorage", targetId: "settings-target-deviceStorage" },
  { id: "language", category: "Appearance", termsKey: "searchTerms.language", targetId: "settings-target-language" },
  { id: "accentColor", category: "Appearance", termsKey: "searchTerms.accentColor", targetId: "settings-target-accentColor" },
  { id: "buttonColor", category: "Appearance", termsKey: "searchTerms.buttonColor", targetId: "settings-target-buttonColor" },
  { id: "interfaceDensity", category: "Appearance", termsKey: "searchTerms.interfaceDensity", targetId: "settings-target-interfaceDensity" },
  { id: "animationsTooltips", category: "Appearance", termsKey: "searchTerms.animationsTooltips", targetId: "settings-target-animationsTooltips" },
  { id: "minimizeToTray", category: "Application Behavior", termsKey: "searchTerms.minimizeToTray", targetId: "settings-target-minimizeToTray" },
  { id: "trayHibernation", category: "Application Behavior", termsKey: "searchTerms.trayHibernation", targetId: "settings-target-trayHibernation" },
  { id: "minimizeOnLaunch", category: "Application Behavior", termsKey: "searchTerms.minimizeOnLaunch", targetId: "settings-target-minimizeOnLaunch" },
  { id: "instanceConsole", category: "Application Behavior", termsKey: "searchTerms.instanceConsole", targetId: "settings-target-instanceConsole" },
  { id: "toastNotifications", category: "Notifications", termsKey: "searchTerms.toastNotifications", targetId: "settings-target-toastNotifications" },
  { id: "discordPresence", category: "Privacy & Security", termsKey: "searchTerms.discordPresence", targetId: "settings-target-discordPresence" },
  { id: "automaticUpdateChecks", category: "Privacy & Security", termsKey: "searchTerms.automaticUpdateChecks", targetId: "settings-target-automaticUpdateChecks" },
  { id: "shareAnonymousAnalytics", category: "Privacy & Security", termsKey: "searchTerms.shareAnonymousAnalytics", targetId: "settings-target-shareAnonymousAnalytics" },
  { id: "resetPreferences", category: "About", termsKey: "searchTerms.resetPreferences", targetId: "settings-target-resetPreferences" },
  { id: "applicationVersion", category: "About", termsKey: "searchTerms.applicationVersion", targetId: "settings-target-applicationVersion" },
];

const categoryIcons = Object.fromEntries(categories.map(({ name, icon }) => [name, icon])) as Record<SettingsCategory, typeof Blocks>;

function makeDraft(preferences: LauncherPreferences, config?: LauncherConfig): SettingsDraft {
  return {
    preferences: { ...DEFAULT_LAUNCHER_PREFERENCES, ...preferences },
    preferredMinecraftVersion: config?.preferredMinecraftVersion ?? "",
    preferredJavaPath: config?.preferredJavaPath ?? "",
    preferredJavaSource: config?.preferredJavaSource ?? "mojang",
  };
}

function SettingsRow({ id, title, description, children }: { id?: string; title: React.ReactNode; description: string; children: React.ReactNode }) {
  return <div id={id} role={id ? "group" : undefined} aria-labelledby={id ? `${id}-label` : undefined} tabIndex={id ? -1 : undefined} className="global-settings-row">
    <div className="global-settings-row-copy"><strong id={id ? `${id}-label` : undefined}>{title}</strong><small>{description}</small></div>
    <div className="global-settings-row-control">{children}</div>
  </div>;
}

function describeUpdateStatus(status: string, t: (key: string) => string) {
  switch (status) {
    case "idle": return t("updates.status.idle");
    case "checking": return t("updates.status.checking");
    case "upToDate": return t("updates.status.upToDate");
    case "updateAvailable": return t("updates.status.updateAvailable");
    case "downloading": return t("updates.status.downloading");
    case "verifying": return t("updates.status.verifying");
    case "preparingInstall": return t("updates.status.preparingInstall");
    case "installing": return t("updates.status.installing");
    case "restarting": return t("updates.status.restarting");
    case "completed": return t("updates.status.completed");
    case "manualInstallationRequired": return t("updates.status.manualInstallationRequired");
    case "failed": return t("updates.status.failed");
    default: return t("updates.status.unknown");
  }
}

function describeUpdaterAvailability(status: string, desktop: boolean, t: (key: string) => string) {
  if (!desktop) return t("updates.availability.desktopRequired");
  if (status === "manualInstallationRequired") return t("updates.availability.manualInstall");
  if (status === "failed") return t("updates.availability.checkFailed");
  if (status === "idle") return t("updates.availability.notChecked");
  return t("updates.availability.available");
}

function describeUpdateProgress(
  progress: InnoUpdateProgress,
  t: TFunction,
  locale: string,
) {
  if (progress.status !== "downloading") return describeUpdateStatus(progress.status, (key) => t(key));
  const formatSize = (bytes: number) => {
    const unit = bytes >= 1_000_000_000 ? "GB" : "MB";
    const divisor = unit === "GB" ? 1_000_000_000 : 1_000_000;
    return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / divisor)} ${unit}`;
  };
  const downloaded = formatSize(progress.downloadedBytes);
  const total = progress.totalBytes === null ? null : formatSize(progress.totalBytes);
  const speed = progress.bytesPerSecond === null
    ? null
    : new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(progress.bytesPerSecond / 1_000_000);
  if (total === null) {
    return speed === null
      ? t("updates.progress.downloaded", { downloaded })
      : t("updates.progress.downloadedWithSpeed", { downloaded, speed });
  }
  if (speed !== null && progress.percentage !== null) {
    return t("updates.progress.totalWithSpeedAndPercentage", {
      downloaded,
      total,
      speed,
      percentage: new Intl.NumberFormat(locale).format(progress.percentage),
    });
  }
  if (speed !== null) return t("updates.progress.totalWithSpeed", { downloaded, total, speed });
  return t("updates.progress.total", { downloaded, total });
}

function describePresenceStatus(status: string, t: (key: string) => string) {
  switch (status) {
    case "enabled": return t("discord.status.enabled");
    case "disabled": return t("discord.status.disabled");
    case "connected": return t("discord.status.connected");
    case "connecting": return t("discord.status.connecting");
    case "unavailable": return t("discord.status.unavailable");
    default: return t("discord.status.unknown");
  }
}

export function Settings({
  isOpen,
  preferences,
  initialSessionState,
  onSessionStateChange,
  innoUpdate,
  onCheckInnoUpdates,
  onPreviewAppearance,
  onDiscardAppearancePreview,
  onClose,
  onSave,
  onTrayHibernationChange,
  onShowToast,
  onDeleteInstance,
}: SettingsProps) {
  const { t, i18n } = useTranslation(["settings", "common"]);
  const [category, setCategory] = useState<SettingsCategory>(initialSessionState?.category ?? "Minecraft");
  const [draft, setDraft] = useState<SettingsDraft>(() => makeDraft(preferences));
  const [initialDraft, setInitialDraft] = useState<SettingsDraft>(() => makeDraft(preferences));
  const [search, setSearch] = useState(initialSessionState?.search ?? "");
  const [settingsScrollTop, setSettingsScrollTop] = useState(initialSessionState?.scrollTop ?? 0);
  const [searchResultsOpen, setSearchResultsOpen] = useState(false);
  const [activeSearchIndex, setActiveSearchIndex] = useState(-1);
  const [pendingSearchTarget, setPendingSearchTarget] = useState<{ category: SettingsCategory; targetId: string } | null>(null);
  const [javaRuntimes, setJavaRuntimes] = useState<JavaRuntime[]>([]);
  const [systemMemory, setSystemMemory] = useState<SystemMemory | null>(null);
  const [storageReport, setStorageReport] = useState<StorageReport | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [storageSort, setStorageSort] = useState<{ field: StorageSortField; direction: StorageSortDirection }>({ field: "size", direction: "desc" });
  const [deleteTarget, setDeleteTarget] = useState<StorageInstance | null>(null);
  const [deletingInstanceId, setDeletingInstanceId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [versions, setVersions] = useState<MinecraftVersion[]>([]);
  const [javaLoading, setJavaLoading] = useState(true);
  const [versionsLoading, setVersionsLoading] = useState(true);
  const [configLoading, setConfigLoading] = useState(false);
  const [configLoadError, setConfigLoadError] = useState(false);
  const [checkingInnoUpdates, setCheckingInnoUpdates] = useState(false);
  const [innoCheckError, setInnoCheckError] = useState("");
  const [applicationInfo, setApplicationInfo] = useState<ApplicationInfo | null>(null);
  const [applicationInfoError, setApplicationInfoError] = useState("");
  const [discordPresenceStatus, setDiscordPresenceStatus] = useState("checking");
  const [saving, setSaving] = useState(false);
  const [trayHibernationSaving, setTrayHibernationSaving] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<LocalizedSettingsMessage | null>(null);
  const [resetConfirmation, setResetConfirmation] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const suppressSearchFocusOpenRef = useRef(false);
  const searchAnchorRef = useRef<HTMLLabelElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const settingsScrollRef = useRef<HTMLElement>(null);
  const pendingSessionRestoreRef = useRef<SettingsSessionState | null>(initialSessionState ?? null);
  const sessionRestoreConsumedRef = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const trayHibernationSequenceRef = useRef(0);
  const trayHibernationPendingRef = useRef(0);
  const trayHibernationSavedRef = useRef(preferences.trayHibernationEnabled);
  const trayHibernationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const initialJson = JSON.stringify(initialDraft);
  const draftJson = JSON.stringify(draft);
  const dirty = initialJson !== draftJson;

  const focusSearchAfterDismissal = () => {
    const input = searchRef.current;
    if (!input || document.activeElement === input) return;
    suppressSearchFocusOpenRef.current = true;
    input.focus({ preventScroll: true });
  };

  const refreshStorage = useCallback(async () => {
    if (!isTauri()) {
      setStorageError("desktopOnly");
      return;
    }
    setStorageLoading(true);
    setStorageError("");
    try {
      setStorageReport(await invoke<StorageReport>("get_storage_report"));
    } catch (reason) {
      console.error("Unable to load launcher storage information.", reason);
      setStorageError("loadFailed");
    } finally {
      setStorageLoading(false);
    }
  }, []);

  const sortedStorageInstances = useMemo(
    () => sortStorageInstances(storageReport?.instances ?? [], storageSort.field, storageSort.direction),
    [storageReport, storageSort],
  );

  const sortStorageBy = (field: StorageSortField) => {
    setStorageSort((current) => ({
      field,
      direction: current.field === field
        ? current.direction === "desc" ? "asc" : "desc"
        : field === "size" ? "desc" : "asc",
    }));
  };

  const confirmStorageDelete = async () => {
    if (!deleteTarget) return;
    setDeletingInstanceId(deleteTarget.id);
    setDeleteError("");
    try {
      await onDeleteInstance(deleteTarget.id);
      setDeleteTarget(null);
      await refreshStorage();
    } catch (reason) {
      console.error("Unable to delete the selected instance from storage settings.", reason);
      setDeleteError("deleteFailed");
    } finally {
      setDeletingInstanceId(null);
    }
  };

  useLayoutEffect(() => {
    if (isOpen) setClosing(false);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        previousFocusRef.current?.focus();
      }
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setCategory(initialSessionState?.category ?? "Minecraft");
    setSearch(initialSessionState?.search ?? "");
    setSettingsScrollTop(initialSessionState?.scrollTop ?? 0);
    setError(null);
    setCheckingInnoUpdates(false);
    setInnoCheckError("");
    setApplicationInfo(null);
    setApplicationInfoError("");
    setConfigLoadError(false);
    const base = makeDraft(preferences);
    setDraft(base);
    setInitialDraft(base);
    trayHibernationSavedRef.current = base.preferences.trayHibernationEnabled;
    closeRef.current?.focus();

    if (!isTauri()) {
      setConfigLoading(false);
      setJavaLoading(false);
      setVersionsLoading(false);
      return;
    }

    let active = true;
    setConfigLoading(true);
    setJavaLoading(true);
    void Promise.all([
      invoke<JavaRuntime[]>("get_java_runtimes"),
      invoke<SystemMemory>("get_system_memory"),
    ]).then(([runtimes, memory]) => {
      if (!active) return;
      setJavaRuntimes(runtimes);
      setSystemMemory(memory);
    }).catch((reason: unknown) => {
      if (active) {
        console.error("Unable to load global settings.", reason);
        setError({ key: "messages.settingsLoadFailed" });
      }
    }).finally(() => { if (active) setJavaLoading(false); });
    void invoke<LauncherConfig>("get_launcher_config").then((config) => {
      if (!active) return;
      const configured = makeDraft(preferences, config);
      setDraft((current) => ({
        ...current,
        preferredMinecraftVersion: configured.preferredMinecraftVersion,
        preferredJavaPath: configured.preferredJavaPath,
        preferredJavaSource: configured.preferredJavaSource,
      }));
      setInitialDraft((current) => ({
        ...current,
        preferredMinecraftVersion: configured.preferredMinecraftVersion,
        preferredJavaPath: configured.preferredJavaPath,
        preferredJavaSource: configured.preferredJavaSource,
      }));
    }).catch((reason: unknown) => {
      if (!active) return;
      console.error("Unable to load saved launcher preferences.", reason);
      setConfigLoadError(true);
      setError({ key: "messages.savedSettingsLoadFailed" });
    }).finally(() => {
      if (active) setConfigLoading(false);
    });

    void invoke<MinecraftVersion[]>("get_minecraft_versions", { includeSnapshots: false })
      .then((available) => { if (active) setVersions(available); })
      .catch((reason: unknown) => {
        if (active) {
          console.error("Unable to load official Minecraft releases.", reason);
          setError({ key: "messages.minecraftReleasesLoadFailed" });
        }
      })
      .finally(() => { if (active) setVersionsLoading(false); });
    void invoke<ApplicationInfo>("get_application_info").then((info) => {
      if (active) setApplicationInfo(info);
    }).catch((reason: unknown) => {
      if (active) {
        console.error("Unable to read application system information.", reason);
        setApplicationInfoError("about.systemInformationUnavailable");
      }
    });
    void invoke<string>("get_discord_presence_status").then((status) => {
      if (active) setDiscordPresenceStatus(status);
    }).catch((reason: unknown) => {
      if (active) {
        console.warn("Unable to read Discord Rich Presence status.", reason);
        setDiscordPresenceStatus("unavailable");
      }
    });
    return () => { active = false; };
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!isOpen) {
      pendingSessionRestoreRef.current = initialSessionState ?? null;
      sessionRestoreConsumedRef.current = false;
      return;
    }

    if (!sessionRestoreConsumedRef.current && !pendingSessionRestoreRef.current && initialSessionState) {
      pendingSessionRestoreRef.current = initialSessionState;
    }
    const session = pendingSessionRestoreRef.current;
    const scrollPanel = settingsScrollRef.current;
    if (!session || sessionRestoreConsumedRef.current || session.category !== category || !scrollPanel) return;

    scrollPanel.scrollTop = session.scrollTop;
    setSettingsScrollTop(session.scrollTop);
    pendingSessionRestoreRef.current = null;
    sessionRestoreConsumedRef.current = true;
  }, [category, initialSessionState, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    onSessionStateChange?.({
      category,
      search,
      scrollTop: settingsScrollTop,
      canHibernate: initialSessionState?.canHibernate !== false
        && !saving
        && !trayHibernationSaving
        && !closing
        && !configLoading
        && !versionsLoading
        && !checkingInnoUpdates
        && !resetConfirmation
        && deleteTarget === null
        && deletingInstanceId === null
        && !searchResultsOpen,
    });
  }, [
    category,
    checkingInnoUpdates,
    closing,
    configLoading,
    deleteTarget,
    deletingInstanceId,
    isOpen,
    onSessionStateChange,
    resetConfirmation,
    saving,
    search,
    searchResultsOpen,
    settingsScrollTop,
    trayHibernationSaving,
    versionsLoading,
  ]);

  useEffect(() => {
    if (isOpen && category === "Storage") void refreshStorage();
  }, [isOpen, category, refreshStorage]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const nestedDialogs = document.querySelectorAll<HTMLElement>(".modal-backdrop:not([aria-hidden='true']) .modal");
      if (event.key === "Escape") {
        if (nestedDialogs.length > 0 && nestedDialogs.item(nestedDialogs.length - 1) !== dialogRef.current) return;
        if (!claimEscapeKeydown(event) || closing) return;
        if (searchResultsOpen) {
          setSearchResultsOpen(false);
          setActiveSearchIndex(-1);
          focusSearchAfterDismissal();
        } else {
          void requestClose();
        }
        return;
      }
      if (
        closing
        || event.defaultPrevented
        || (nestedDialogs.length > 0 && nestedDialogs.item(nestedDialogs.length - 1) !== dialogRef.current)
      ) return;
      if (event.key === "/") {
        if (!(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
          searchRef.current?.focus();
        }
      } else if (event.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]',
        )).filter((element) => element.offsetParent !== null);
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && (document.activeElement === first || !dialogRef.current.contains(document.activeElement))) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current.contains(document.activeElement))) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, closing, dirty, searchResultsOpen]);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  const searchResults = useMemo(() => {
    const query = search.trim().toLocaleLowerCase(i18n.language);
    if (!query) return [];
    return searchableSettings.filter((item) => [
      t(`searchLabels.${item.id}`),
      t(`categories.${item.category}`),
      t(item.termsKey),
    ].join(" ").toLocaleLowerCase(i18n.language).includes(query));
  }, [i18n.language, search, t]);

  const activeSearchResult = searchResults[activeSearchIndex] ?? null;

  useLayoutEffect(() => {
    if (!isOpen || !pendingSearchTarget || pendingSearchTarget.category !== category) return;
    const scrollPanel = settingsScrollRef.current;
    const target = document.getElementById(pendingSearchTarget.targetId);
    if (!scrollPanel || !(target instanceof HTMLElement)) {
      console.error("Settings search target is missing from its category.", pendingSearchTarget.targetId);
      setPendingSearchTarget(null);
      return;
    }

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      || preferences.reducedMotion
      || document.documentElement.dataset.reducedMotion === "true";
    target.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
    const focusTarget = target.querySelector<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]',
    ) ?? target;
    focusTarget.focus({ preventScroll: true });
    setSettingsScrollTop(scrollPanel.scrollTop);
    setPendingSearchTarget(null);
  }, [category, isOpen, pendingSearchTarget, preferences.reducedMotion]);

  const selectCategory = (nextCategory: SettingsCategory) => {
    setCategory(nextCategory);
    setSettingsScrollTop(0);
    setPendingSearchTarget(null);
    setError(null);
  };

  const selectSearchResult = (result: (typeof searchableSettings)[number]) => {
    setSearchResultsOpen(false);
    setActiveSearchIndex(-1);
    setSearch("");
    setSettingsScrollTop(0);
    setPendingSearchTarget({ category: result.category, targetId: result.targetId });
    setCategory(result.category);
    setError(null);
  };

  const close = () => {
    if (closing) return;
    setSearch("");
    setSearchResultsOpen(false);
    setActiveSearchIndex(-1);
    setPendingSearchTarget(null);
    setError(null);
    if (previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setClosing(true);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      || preferences.reducedMotion
      || document.documentElement.dataset.reducedMotion === "true";
    const delay = reducedMotion
      ? 0
      : preferences.animationIntensity === "full"
        ? 150
        : preferences.animationIntensity === "reduced"
          ? 90
          : 0;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, delay);
  };

  async function requestClose() {
    if (saving || trayHibernationSaving || closing) return;
    if (dirty && !await confirmAction(t("messages.discardUnsavedChanges"), t("ui.settingsTitle"))) return;
    onDiscardAppearancePreview();
    close();
  }

  const updatePreferences = <Key extends keyof LauncherPreferences>(key: Key, value: LauncherPreferences[Key]) => {
    const nextPreferences = { ...draft.preferences, [key]: value };
    setDraft({ ...draft, preferences: nextPreferences });
    onPreviewAppearance(nextPreferences);
  };

  const updatePreferenceBatch = (values: Partial<LauncherPreferences>) => {
    const nextPreferences = { ...draft.preferences, ...values };
    setDraft({ ...draft, preferences: nextPreferences });
    onPreviewAppearance(nextPreferences);
  };

  const updateTrayHibernation = (enabled: boolean) => {
    const sequence = ++trayHibernationSequenceRef.current;
    trayHibernationPendingRef.current += 1;
    setTrayHibernationSaving(true);
    setError(null);
    setDraft((current) => ({
      ...current,
      preferences: { ...current.preferences, trayHibernationEnabled: enabled },
    }));

    const write = trayHibernationQueueRef.current
      .catch(() => undefined)
      .then(() => onTrayHibernationChange(enabled));
    trayHibernationQueueRef.current = write.then(() => undefined, () => undefined);

    void write.then((savedValue) => {
      trayHibernationSavedRef.current = savedValue;
      if (sequence !== trayHibernationSequenceRef.current) return;
      setDraft((current) => ({
        ...current,
        preferences: { ...current.preferences, trayHibernationEnabled: savedValue },
      }));
      setInitialDraft((current) => ({
        ...current,
        preferences: { ...current.preferences, trayHibernationEnabled: savedValue },
      }));
    }).catch((reason: unknown) => {
      console.error("Unable to persist Tray Hibernation preference.", reason);
      if (sequence === trayHibernationSequenceRef.current) {
        const savedValue = trayHibernationSavedRef.current;
        setDraft((current) => ({
          ...current,
          preferences: { ...current.preferences, trayHibernationEnabled: savedValue },
        }));
        setInitialDraft((current) => ({
          ...current,
          preferences: { ...current.preferences, trayHibernationEnabled: savedValue },
        }));
        setError({ key: "messages.settingsSaveFailed" });
      }
    }).finally(() => {
      trayHibernationPendingRef.current -= 1;
      if (trayHibernationPendingRef.current === 0) setTrayHibernationSaving(false);
    });
  };

  const checkForLauncherUpdates = async () => {
    if (checkingInnoUpdates || innoUpdate.status === "checking") return;
    setCheckingInnoUpdates(true);
    setInnoCheckError("");
    try {
      const result = await onCheckInnoUpdates();
      if (result.status === "failed" || result.status === "manualInstallationRequired") {
        if (result.message) console.error("Launcher update check reported a failure.", result.errorCode, result.message);
        setInnoCheckError("updates.checkFailed");
      }
    } catch (reason) {
      console.error("Unable to check for launcher updates.", reason);
      setInnoCheckError("updates.checkFailed");
    } finally {
      setCheckingInnoUpdates(false);
    }
  };

  const chooseDirectory = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: t("newInstances.chooseDirectoryTitle") });
      if (typeof selected === "string") updatePreferences("defaultMinecraftDirectory", selected);
    } catch (reason) {
      console.error("Unable to select the Minecraft directory.", reason);
      setError({ key: "newInstances.chooseDirectoryFailed" });
    }
  };

  const save = async () => {
    setError(null);
    const minimum = draft.preferences.defaultMemoryMinMb;
    const maximum = draft.preferences.defaultMemoryMaxMb;
    const recommended = systemMemory?.recommendedMaxMb ?? maximum;
    if (!validateMemoryDefaults(minimum, maximum, recommended)) {
      setCategory("Java & Memory");
      setError({
        key: "messages.memoryRangeInvalid",
        values: { recommended: new Intl.NumberFormat(i18n.language).format(recommended) },
      });
      return;
    }
    if (!validateAppearancePreferences(draft.preferences)) {
      setCategory("Appearance");
      setError({ key: "messages.appearanceInvalid" });
      return;
    }
    setSaving(true);
    try {
      const savedPreferences = await onSave(draft);
      const savedDraft = { ...draft, preferences: savedPreferences };
      setDraft(savedDraft);
      setInitialDraft(savedDraft);
      onShowToast(t("messages.settingsSaved"));
      close();
    } catch (reason) {
      console.error("Unable to save launcher settings.", reason);
      setError({ key: "messages.settingsSaveFailed" });
    } finally {
      setSaving(false);
    }
  };

  const resetToDefaults = () => {
    const preferences = { ...DEFAULT_LAUNCHER_PREFERENCES };
    setDraft({
      preferences,
      preferredMinecraftVersion: "",
      preferredJavaPath: "",
      preferredJavaSource: "mojang",
    });
    onPreviewAppearance(preferences);
    setResetConfirmation(false);
    setError(null);
  };

  if (!isOpen) return null;
  const appShell = document.querySelector(".app-shell");
  if (!appShell) return null;

  const filteredSections = categories.filter(({ name }) => name === category);
  const SelectedIcon = categoryIcons[category];

  return createPortal(
    <div className={`global-settings-backdrop${closing ? " is-closing" : ""}`} aria-hidden={closing || undefined} onMouseDown={(event) => {
      if (event.target === event.currentTarget) void requestClose();
    }}>
      <section
        ref={dialogRef}
        className={`global-settings-dialog${closing ? " is-closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="global-settings-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <aside className="global-settings-sidebar">
          <div className="global-settings-sidebar-heading">
            <h2 id="global-settings-title">{t("ui.settingsTitle")}</h2>
            <span>{t("ui.launcherPreferences")}</span>
          </div>
          <nav aria-label={t("categories.navigation")}>
            {categories.map(({ name, icon: Icon }) => <button
              key={name}
              type="button"
              className={category === name ? "active" : ""}
              aria-current={category === name ? "page" : undefined}
              onClick={() => selectCategory(name)}
            ><Icon size={16} /><span>{t(`categories.${name}`)}</span></button>)}
          </nav>
          <p className="global-settings-sidebar-note">{t("ui.accountsProfileMenuNote")}</p>
        </aside>

        <div
          className="global-settings-content"
        >
          <header className="global-settings-header">
            <div className="global-settings-heading">
              <span className="global-settings-heading-icon"><SelectedIcon size={17} /></span>
              <div><h3>{t(`categories.${category}`)}</h3><p>{t(`descriptions.${category}`)}</p></div>
            </div>
            <label ref={searchAnchorRef} className="global-settings-search">
              <Search size={15} aria-hidden="true" />
              <input
                ref={searchRef}
                value={search}
                role="combobox"
                aria-autocomplete="list"
                aria-controls={search.trim() ? "global-settings-search-results" : undefined}
                aria-expanded={searchResultsOpen && Boolean(search.trim())}
                aria-activedescendant={activeSearchResult ? `global-settings-search-result-${activeSearchResult.id}` : undefined}
                onFocus={() => {
                  if (suppressSearchFocusOpenRef.current) {
                    suppressSearchFocusOpenRef.current = false;
                    return;
                  }
                  setSearchResultsOpen(Boolean(search.trim()));
                  setActiveSearchIndex(-1);
                }}
                onChange={(event) => {
                  const value = event.target.value;
                  setSearch(value);
                  setActiveSearchIndex(-1);
                  setSearchResultsOpen(Boolean(value.trim()));
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" && searchResults.length > 0) {
                    event.preventDefault();
                    setSearchResultsOpen(true);
                    setActiveSearchIndex((current) => current < 0 ? 0 : Math.min(current + 1, searchResults.length - 1));
                  } else if (event.key === "ArrowUp" && searchResults.length > 0) {
                    event.preventDefault();
                    setSearchResultsOpen(true);
                    setActiveSearchIndex((current) => current <= 0 ? searchResults.length - 1 : current - 1);
                  } else if (event.key === "Enter" && searchResultsOpen && activeSearchResult) {
                    event.preventDefault();
                    selectSearchResult(activeSearchResult);
                  }
                }}
                placeholder={t("ui.searchPlaceholder")}
                aria-label={t("ui.searchPlaceholder")}
              />
              {search ? <button type="button" aria-label={t("ui.clearSearch")} onClick={() => { setSearch(""); setSearchResultsOpen(false); setActiveSearchIndex(-1); }}><X size={14} /></button> : <kbd>/</kbd>}
            </label>
            <button ref={closeRef} className="global-settings-close" type="button" aria-label={t("ui.closeSettings")} title={t("ui.closeSettings")} onClick={requestClose}><X size={17} /></button>
          </header>

          <AnchoredPopover
            anchorRef={searchAnchorRef}
            open={isOpen && searchResultsOpen && Boolean(search.trim())}
            onClose={() => { setSearchResultsOpen(false); setActiveSearchIndex(-1); }}
            onEscape={() => { setSearchResultsOpen(false); setActiveSearchIndex(-1); focusSearchAfterDismissal(); }}
            className="global-settings-search-popover"
          >
          {search ? <div id="global-settings-search-results" className="global-settings-search-results" role="listbox" aria-label={t("ui.matchingSettingsLabel")}>
            <span className="global-settings-search-caption">{searchResults.length ? t("ui.matchingSettings", { count: searchResults.length }) : t("ui.noMatchingSettings")}</span>
            {searchResults.map((result, index) => <button
              key={result.id}
              id={`global-settings-search-result-${result.id}`}
              type="button"
              role="option"
              aria-selected={activeSearchIndex === index}
              tabIndex={-1}
              onClick={() => selectSearchResult(result)}
            ><span><strong>{t(`searchLabels.${result.id}`)}</strong><small>{t(`categories.${result.category}`)}</small></span><ChevronRight size={15} /></button>)}
          </div> : null}
          </AnchoredPopover>

          <main
            ref={settingsScrollRef}
            className="global-settings-scroll"
            key={category}
            onScroll={(event) => setSettingsScrollTop(event.currentTarget.scrollTop)}
          >
            {filteredSections.map(({ name }) => <div className="global-settings-section" key={name}>
              {name === "Minecraft" ? <>
                <div className="global-settings-group">
                  <h4>{t("ui.newInstances")}</h4>
                  <SettingsRow id="settings-target-preferredMinecraftRelease" title={t("ui.preferredMinecraftRelease")} description={t("ui.preferredMinecraftReleaseDescription")}>
                    <AnchoredSelect ariaLabel={t("ui.preferredMinecraftRelease")} value={draft.preferredMinecraftVersion} disabled={configLoading || Boolean(configLoadError) || versionsLoading || versions.length === 0} onValueChange={(value) => setDraft((current) => ({ ...current, preferredMinecraftVersion: value }))} placeholder={t("ui.latestAvailableRelease")} options={versions.map((version) => ({ value: version.id, label: version.id }))} />
                  </SettingsRow>
                  <SettingsRow id="settings-target-defaultInstanceDirectory" title={t("ui.defaultGameDirectory")} description={t("ui.defaultGameDirectoryDescription")}>
                    <div className="global-settings-path-control">
                      <span title={draft.preferences.defaultMinecraftDirectory ?? t("ui.fableManagedInstanceFolders")}>{draft.preferences.defaultMinecraftDirectory ?? t("ui.fableManaged")}</span>
                      {draft.preferences.defaultMinecraftDirectory ? <button type="button" className="global-settings-quiet-button" onClick={() => updatePreferences("defaultMinecraftDirectory", null)}>{t("ui.reset")}</button> : null}
                      <Button type="button" variant="secondary" onClick={() => void chooseDirectory()}>{t("ui.choose")}</Button>
                    </div>
                  </SettingsRow>
                  <p className="global-settings-note">{t("ui.vanillaDefaultNote")}</p>
                </div>
              </> : null}

              {name === "Java & Memory" ? <>
                <div id="settings-target-preferredJavaRuntime" role="group" aria-label={t("searchLabels.preferredJavaRuntime")} tabIndex={-1} className="global-settings-group">
                  {configLoading || configLoadError ? <p className="global-settings-note">{configLoading ? t("ui.loadingSavedJavaPreferences") : t("ui.javaPreferencesUnavailable")}</p> : <JavaManager
                    runtimes={javaRuntimes}
                    loading={javaLoading}
                    preferredJavaPath={draft.preferredJavaPath}
                    source={draft.preferredJavaSource}
                    onRefresh={async () => setJavaRuntimes(await invoke<JavaRuntime[]>("get_java_runtimes"))}
                    onPreferredJavaChange={async (path) => setDraft((current) => ({ ...current, preferredJavaPath: path }))}
                    onSourceChange={async (source) => setDraft((current) => ({ ...current, preferredJavaSource: source }))}
                  />}
                </div>
                <div id="settings-target-defaultMemoryAllocation" role="group" aria-label={t("ui.defaultMemoryForNewInstances")} tabIndex={-1} className="global-settings-group">
                  <h4>{t("ui.defaultMemoryForNewInstances")}</h4>
                  <p className="global-settings-note">{systemMemory ? t("ui.systemMemorySummary", {
                    total: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(systemMemory.totalBytes / 1024 ** 3),
                    recommended: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(systemMemory.recommendedMaxMb / 1024),
                  }) : t("ui.detectingSystemMemory")}</p>
                  <div className="global-settings-fields">
                    <label><span>{t("ui.minimumHeap")}</span><input type="number" min="512" step="256" value={draft.preferences.defaultMemoryMinMb} onChange={(event) => updatePreferences("defaultMemoryMinMb", Number(event.target.value))} /></label>
                    <label><span>{t("ui.maximumHeap")}</span><input type="number" min="512" step="256" max={systemMemory?.recommendedMaxMb} value={draft.preferences.defaultMemoryMaxMb} onChange={(event) => updatePreferences("defaultMemoryMaxMb", Number(event.target.value))} /></label>
                  </div>
                  <p className="global-settings-note">{t("ui.existingMemorySettingsNote")}</p>
                </div>
              </> : null}

              {name === "Downloads" ? <div className="global-settings-group">
                <h4>{t("ui.downloadConcurrency")}</h4>
                <SettingsRow id="settings-target-concurrentDownloads" title={t("ui.simultaneousDownloads")} description={t("ui.simultaneousDownloadsDescription")}>
                  <AnchoredSelect ariaLabel={t("ui.simultaneousDownloads")} value={String(draft.preferences.maxParallelDownloads)} onValueChange={(value) => updatePreferences("maxParallelDownloads", Number(value))} options={[1, 2, 4, 6, 8, 12, 16].map((count) => ({ value: String(count), label: t("ui.downloadsAtATime", { count }) }))} />
                </SettingsRow>
                <p className="global-settings-note">{t("ui.downloadWorkflowNote")}</p>
              </div> : null}

              {name === "Storage" ? <>
                <div id="settings-target-deviceStorage" role="group" aria-label={t("ui.deviceStorage")} tabIndex={-1} className="global-settings-group">
                  <div className="global-settings-storage-heading">
                    <h4>{t("ui.deviceStorage")}</h4>
                    <Button type="button" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => void refreshStorage()} disabled={storageLoading}>
                      {storageLoading ? t("ui.refreshing") : t("ui.refresh")}
                    </Button>
                  </div>
                  {storageLoading && !storageReport ? <p className="global-settings-note" role="status">{t("ui.readingStorage")}</p> : null}
                  {storageError ? <p className="global-settings-error" role="alert">{t(`storage.${storageError}`)}</p> : null}
                  {storageReport?.volumes.length ? <div className="global-settings-storage-volumes">
                    {storageReport.volumes.map((volume) => {
                      const usagePercent = volume.totalBytes && volume.usedBytes !== null
                        ? Math.min(100, Math.max(0, (volume.usedBytes / volume.totalBytes) * 100))
                        : null;
                      const totalLabel = volume.totalBytes === null ? t("ui.unavailable") : formatStorageBytes(volume.totalBytes);
                      return <section className="global-settings-storage-volume" key={volume.id}>
                        <div className="global-settings-storage-volume-heading">
                          <strong>{volume.mountPoint}</strong>
                          <span>{usagePercent === null ? t("ui.usageUnavailable") : t("ui.percentUsed", { percentage: new Intl.NumberFormat(i18n.language).format(Math.round(usagePercent)) })}</span>
                        </div>
                        {usagePercent === null ? <p className="global-settings-note">{t("ui.filesystemCapacityUnavailable")}</p> : <div
                          className="global-settings-storage-bar"
                          role="img"
                          aria-label={t("ui.storagePercentLabel", { percentage: new Intl.NumberFormat(i18n.language).format(Math.round(usagePercent)), totalLabel })}
                        ><span style={{ width: `${usagePercent}%` }} /></div>}
                        <div className="global-settings-storage-stats">
                          <div><span>{t("ui.totalStorage")}</span><strong>{volume.totalBytes === null ? t("ui.unavailable") : formatStorageBytes(volume.totalBytes)}</strong></div>
                          <div><span>{t("ui.used")}</span><strong>{volume.usedBytes === null ? t("ui.unavailable") : formatStorageBytes(volume.usedBytes)}</strong></div>
                          <div><span>{t("ui.available")}</span><strong>{volume.availableBytes === null ? t("ui.unavailable") : formatStorageBytes(volume.availableBytes)}</strong></div>
                        </div>
                      </section>;
                    })}
                  </div> : !storageLoading && !storageError ? <p className="global-settings-note">{t("ui.filesystemCapacityUnavailable")}</p> : null}
                </div>

                <div className="global-settings-group global-settings-storage-instances">
                  <div className="global-settings-storage-heading">
                    <h4>{t("ui.yourInstances")}</h4>
                    <span>{t("ui.instanceCount", { count: storageReport?.instances.length ?? 0 })}</span>
                  </div>
                  {storageLoading && !storageReport ? <p className="global-settings-note" role="status">{t("ui.calculatingInstanceSizes")}</p> : null}
                  {sortedStorageInstances.length ? <div className="global-settings-storage-table-wrap">
                    <table className="global-settings-storage-table">
                      <thead><tr>
                        <th scope="col"><button type="button" onClick={() => sortStorageBy("name")} aria-label={t("ui.sortByName", { direction: t(storageSort.field === "name" && storageSort.direction === "asc" ? "ui.descending" : "ui.ascending") })}>{t("ui.instance")}</button></th>
                        <th scope="col">{t("ui.versionLoader")}</th>
                        <th scope="col"><button type="button" onClick={() => sortStorageBy("size")} aria-label={t("ui.sortBySize", { direction: t(storageSort.field === "size" && storageSort.direction === "desc" ? "ui.ascending" : "ui.descending") })}>{t("ui.instanceSize")} {storageSort.field === "size" ? (storageSort.direction === "desc" ? "↓" : "↑") : ""}</button></th>
                        <th scope="col">{t("ui.action")}</th>
                      </tr></thead>
                      <tbody>{sortedStorageInstances.map((instance) => <tr key={instance.id}>
                        <td>
                          <div className="global-settings-storage-instance">
                            <span className="global-settings-storage-instance-icon"><InstanceIconImage icon={instance.icon} fallback={<Blocks size={18} aria-hidden="true" />} /></span>
                            <span><strong>{instance.name}</strong><small title={instance.gameDirectory}>{instance.gameDirectory}</small></span>
                          </div>
                        </td>
                        <td>{instance.minecraftVersion || t("ui.versionUnavailable")}<small className="global-settings-storage-loader">{instance.loader}</small></td>
                        <td className="global-settings-storage-size" title={instance.sizeError ? t("ui.instanceSizeUnavailable") : undefined}>{instance.sizeBytes === null ? t("ui.unableToCalculate") : formatStorageBytes(instance.sizeBytes)}<small>{instance.volumeId ? t("ui.driveLabel", { volumeId: instance.volumeId }) : t("ui.driveUnavailable")}</small></td>
                        <td><Button type="button" variant="danger" icon={<Trash2 size={14} />} disabled={deletingInstanceId !== null} onClick={() => { setDeleteTarget(instance); setDeleteError(""); }}>{t("ui.delete")}</Button></td>
                      </tr>)}</tbody>
                    </table>
                  </div> : !storageLoading && !storageError ? <p className="global-settings-note">{t("ui.noManagedInstances")}</p> : null}
                  <p className="global-settings-note">{t("ui.instanceSizeCalculationNote")}</p>
                </div>
              </> : null}

              {name === "Appearance" ? <div className="global-settings-group">
                <SettingsRow id="settings-target-language" title={t("language.title")} description={t("language.description")}>
                  <AnchoredSelect
                    ariaLabel={t("language.title")}
                    value={draft.preferences.languageLocale}
                    onValueChange={(value) => updatePreferences("languageLocale", value as LauncherPreferences["languageLocale"])}
                    options={LANGUAGE_OPTIONS}
                  />
                </SettingsRow>
                <h4>{t("ui.quickPresets")}</h4>
                <div className="global-settings-preset-grid">
                  {([
                    ["default", t("ui.presets.default"), t("ui.presetDescriptions.default")],
                    ["compact", t("ui.presets.compact"), t("ui.presetDescriptions.compact")],
                    ["spacious", t("ui.presets.spacious"), t("ui.presetDescriptions.spacious")],
                    ["high_contrast", t("ui.presets.highContrast"), t("ui.presetDescriptions.highContrast")],
                  ] as const).map(([value, label, hint]) => <button key={value} type="button" className={draft.preferences.appearancePreset === value ? "selected" : ""} aria-pressed={draft.preferences.appearancePreset === value} onClick={() => updatePreferenceBatch(applyAppearancePreset(draft.preferences, value))}>
                    <span>{label}</span><small>{hint}</small>
                  </button>)}
                </div>
                <h4>{t("ui.fineTune")}</h4>
                <SettingsRow id="settings-target-accentColor" title={t("ui.accentColor")} description={t("ui.accentColorDescription")}>
                  <input className="global-settings-color" type="color" value={draft.preferences.customAccentColor} aria-label={t("ui.customAccentColor")} onChange={(event) => updatePreferences("customAccentColor", event.target.value)} />
                </SettingsRow>
                <SettingsRow id="settings-target-buttonColor" title={t("ui.buttonColor")} description={t("ui.buttonColorDescription")}>
                  <span className="global-settings-fixed-color" aria-label={t("ui.buttonColorGreen")}>
                    <span aria-hidden="true" />
                    {t("ui.green")}
                  </span>
                </SettingsRow>
                <SettingsRow title={t("ui.interfaceScale")} description={t("ui.interfaceScaleDescription")}>
                  <div className="global-settings-range"><input type="range" min="80" max="120" step="5" value={draft.preferences.interfaceScalePercent} aria-label={t("ui.interfaceScale")} onChange={(event) => updatePreferences("interfaceScalePercent", Number(event.target.value))} /><output>{new Intl.NumberFormat(i18n.language).format(draft.preferences.interfaceScalePercent)}%</output></div>
                </SettingsRow>
                <SettingsRow id="settings-target-interfaceDensity" title={t("ui.density")} description={t("ui.densityDescription")}>
                  <AnchoredSelect ariaLabel={t("ui.density")} value={draft.preferences.densityPreset} onValueChange={(value) => updatePreferences("densityPreset", value as LauncherPreferences["densityPreset"])} options={[
                    { value: "compact", label: t("ui.compact") }, { value: "comfortable", label: t("ui.comfortable") }, { value: "spacious", label: t("ui.spacious") },
                  ]} />
                </SettingsRow>
                <SettingsRow title={t("ui.libraryCardSize")} description={t("ui.libraryCardSizeDescription")}>
                  <AnchoredSelect ariaLabel={t("ui.libraryCardSize")} value={draft.preferences.libraryCardSize} onValueChange={(value) => updatePreferences("libraryCardSize", value as LauncherPreferences["libraryCardSize"])} options={[
                    { value: "small", label: t("ui.small") }, { value: "medium", label: t("ui.medium") }, { value: "large", label: t("ui.large") },
                  ]} />
                </SettingsRow>
                <SettingsRow title={t("ui.sidebarTooltips")} description={t("ui.sidebarTooltipsDescription")}>
                  <Toggle checked={draft.preferences.showTooltips} onChange={(checked) => updatePreferences("showTooltips", checked)} label={t("ui.sidebarTooltips")} />
                </SettingsRow>
                <SettingsRow id="settings-target-animationsTooltips" title={t("ui.animationIntensity")} description={t("ui.animationIntensityDescription")}>
                  <AnchoredSelect ariaLabel={t("ui.animationIntensity")} value={draft.preferences.animationIntensity} onValueChange={(value) => {
                    const intensity = value as LauncherPreferences["animationIntensity"];
                    updatePreferenceBatch({ animationIntensity: intensity, reducedMotion: intensity !== "full" });
                  }} options={[{ value: "full", label: t("ui.full") }, { value: "reduced", label: t("ui.reduced") }, { value: "off", label: t("ui.off") }]} />
                </SettingsRow>
              </div> : null}

              {name === "Application Behavior" ? <div className="global-settings-group">
                <h4>{t("ui.windowAndGameBehavior")}</h4>
                <SettingsRow id="settings-target-trayHibernation" title={<span className="global-settings-title-with-badge">{t("ui.trayHibernation")}<span className="global-settings-experimental-badge">{t("common:experimental")}</span></span>} description={t("ui.trayHibernationDescription")}>
                  <Toggle checked={draft.preferences.trayHibernationEnabled} onChange={updateTrayHibernation} label={t("ui.trayHibernation")} disabled={saving || trayHibernationSaving} />
                </SettingsRow>
                <SettingsRow id="settings-target-minimizeToTray" title={t("ui.minimizeToTrayOnClose")} description={t("ui.minimizeToTrayOnCloseDescription")}>
                  <Toggle checked={draft.preferences.minimizeToTrayOnClose} onChange={(checked) => updatePreferences("minimizeToTrayOnClose", checked)} label={t("ui.minimizeToTrayOnClose")} />
                </SettingsRow>
                <SettingsRow id="settings-target-minimizeOnLaunch" title={t("ui.minimizeOnLaunch")} description={t("ui.minimizeOnLaunchDescription")}>
                  <Toggle checked={draft.preferences.minimizeToTrayOnMinecraftLaunch} onChange={(checked) => updatePreferences("minimizeToTrayOnMinecraftLaunch", checked)} label={t("ui.minimizeOnLaunch")} />
                </SettingsRow>
                <SettingsRow id="settings-target-instanceConsole" title={t("ui.openInstanceConsole")} description={t("ui.openInstanceConsoleDescription")}>
                  <Toggle checked={draft.preferences.automaticallyOpenInstanceConsole} onChange={(checked) => updatePreferences("automaticallyOpenInstanceConsole", checked)} label={t("ui.openInstanceConsole")} />
                </SettingsRow>
                <SettingsRow title={t("ui.restoreAfterMinecraftCloses")} description={t("ui.restoreAfterMinecraftClosesDescription")}>
                  <Toggle checked={draft.preferences.restoreLauncherWhenMinecraftCloses} onChange={(checked) => updatePreferences("restoreLauncherWhenMinecraftCloses", checked)} label={t("ui.restoreAfterMinecraftCloses")} />
                </SettingsRow>
                <p className="global-settings-note">{t("ui.unsupportedWindowOptionsNote")}</p>
              </div> : null}

              {name === "Notifications" ? <div className="global-settings-group">
                <h4>{t("ui.inAppNotifications")}</h4>
                <SettingsRow id="settings-target-toastNotifications" title={t("ui.toastNotifications")} description={t("ui.toastNotificationsDescription")}>
                  <Toggle checked={draft.preferences.toastNotificationsEnabled} onChange={(checked) => updatePreferences("toastNotificationsEnabled", checked)} label={t("ui.toastNotifications")} />
                </SettingsRow>
                <SettingsRow title={t("ui.successNotifications")} description={t("ui.successNotificationsDescription")}>
                  <Toggle checked={draft.preferences.showSuccessNotifications} onChange={(checked) => updatePreferences("showSuccessNotifications", checked)} label={t("ui.successNotifications")} />
                </SettingsRow>
                <SettingsRow title={t("ui.updateNotifications")} description={t("ui.updateNotificationsDescription")}>
                  <Toggle checked={draft.preferences.showUpdateNotifications} onChange={(checked) => updatePreferences("showUpdateNotifications", checked)} label={t("ui.updateNotifications")} />
                </SettingsRow>
                <SettingsRow title={t("ui.downloadNotifications")} description={t("ui.downloadNotificationsDescription")}>
                  <Toggle checked={draft.preferences.showDownloadNotifications} onChange={(checked) => updatePreferences("showDownloadNotifications", checked)} label={t("ui.downloadNotifications")} />
                </SettingsRow>
                <SettingsRow title={t("ui.errorNotifications")} description={t("ui.errorNotificationsDescription")}>
                  <Toggle checked={draft.preferences.showErrorNotifications} onChange={(checked) => updatePreferences("showErrorNotifications", checked)} label={t("ui.errorNotifications")} />
                </SettingsRow>
                <p className="global-settings-note">{t("ui.notificationOptionsUnavailable")}</p>
              </div> : null}

              {name === "Privacy & Security" ? <>
                <div className="global-settings-group">
                  <h4>{t("ui.launcherPreferences")}</h4>
                  <SettingsRow id="settings-target-shareAnonymousAnalytics" title={t("ui.shareAnonymousAnalytics")} description={t("ui.shareAnonymousAnalyticsDescription")}>
                    <Toggle checked={draft.preferences.analyticsEnabled} onChange={(checked) => updatePreferences("analyticsEnabled", checked)} label={t("ui.shareAnonymousAnalytics")} />
                  </SettingsRow>
                  <p className="global-settings-note">{t("ui.advancedOptionsUnavailable")}</p>
                </div>

                <div className="global-settings-group">
                  <h4>{t("ui.richPresence")}</h4>
                  <SettingsRow id="settings-target-discordPresence" title={t("ui.showFableActivity")} description={t("ui.showFableActivityDescription")}>
                    <Toggle checked={draft.preferences.discordRichPresenceEnabled} onChange={(checked) => updatePreferences("discordRichPresenceEnabled", checked)} label={t("ui.discordRichPresence")} />
                  </SettingsRow>
                  <div className="global-settings-status"><span>{t("ui.status")}</span><strong>{describePresenceStatus(discordPresenceStatus, t)}</strong></div>
                  <p className="global-settings-note">{t("ui.discordActivityNote")}</p>
                </div>

                <div className="global-settings-group">
                  <h4>{t("ui.launcherUpdates")}</h4>
                  <div className="global-settings-status"><span>{t("ui.buildChannel")}</span><strong>{t(APP_VERSION.beta ? "ui.beta" : "ui.stable")}</strong></div>
                  <div className="global-settings-status"><span>{t("ui.updater")}</span><strong>{describeUpdaterAvailability(innoUpdate.status, isTauri(), t)}</strong></div>
                  <div className="global-settings-status"><span>{t("ui.updateStatus")}</span><strong>{describeUpdateStatus(innoUpdate.status, t)}</strong></div>
                  <SettingsRow id="settings-target-automaticUpdateChecks" title={t("ui.automaticUpdateChecks")} description={t("ui.automaticUpdateChecksDescription")}>
                    <Toggle checked={draft.preferences.automaticUpdateChecksEnabled} onChange={(checked) => updatePreferences("automaticUpdateChecksEnabled", checked)} label={t("ui.automaticUpdateChecks")} />
                  </SettingsRow>
                  {["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status)
                    ? <p className="global-settings-note" role="status">{describeUpdateProgress(innoUpdate, t, i18n.language)}</p>
                    : null}
                  {innoUpdate.availableVersion ? <p className="global-settings-note" role="status">{t("ui.versionAvailable", { version: innoUpdate.availableVersion })}</p> : null}
                  {innoUpdate.status === "upToDate" ? <p className="global-settings-note" role="status">{t("ui.latestVersion")}</p> : null}
                  {innoUpdate.status === "manualInstallationRequired" ? <p className="global-settings-note" role="status">{t("updates.availability.manualInstall")}</p> : null}
                  {innoUpdate.status === "failed" ? <p className="global-settings-error" role="alert">{t("ui.updateCheckFailed")}</p> : null}
                  {innoCheckError ? <p className="global-settings-error" role="alert">{t(innoCheckError)}</p> : null}
                  <div className="global-settings-update-actions">
                    <p className="global-settings-note">{t("ui.updateInstallNote")}</p>
                    <Button type="button" variant="secondary" onClick={() => void checkForLauncherUpdates()} disabled={checkingInnoUpdates || ["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status)}>
                      {checkingInnoUpdates || innoUpdate.status === "checking" ? t("ui.checkingForUpdates") : t("ui.checkForUpdates")}
                    </Button>
                  </div>
                </div>
              </> : null}

              {name === "About" ? <>
                <div className="global-settings-group global-settings-about">
                  <section id="settings-target-applicationVersion" className="global-settings-about-info" aria-label={t("ui.applicationInformation")} tabIndex={-1}>
                    <div className="global-settings-about-column">
                      <div className="global-settings-about-value"><span>{t("ui.version")}</span><strong>{APP_VERSION.version}</strong></div>
                      <div className="global-settings-about-value"><span>{t("ui.operatingSystem")}</span><strong>{applicationInfo?.osVersion ?? (applicationInfoError || !isTauri() ? t("ui.unavailable") : t("ui.detecting"))}</strong></div>
                    </div>
                    <div className="global-settings-about-column">
                      <div className="global-settings-about-value"><span>{t("ui.buildChannel")}</span><strong>{t(APP_VERSION.beta ? "ui.beta" : "ui.stable")}</strong></div>
                      <div className="global-settings-about-value"><span>{t("ui.architecture")}</span><strong>{applicationInfo?.architecture ?? (applicationInfoError || !isTauri() ? t("ui.unavailable") : t("ui.detecting"))}</strong></div>
                      <img className="global-settings-about-logo" src={fableLogoUrl} alt={t("ui.fableLauncher")} />
                    </div>
                  </section>
                  {applicationInfoError ? <p className="global-settings-note" role="status">{t(applicationInfoError)}</p> : null}
                  <a
                    className="global-settings-support-link"
                    href="https://discord.gg/Y8EMzETV2U"
                    target="_blank"
                    rel="noreferrer"
                    onClick={(event) => {
                      if (!isTauri()) return;
                      event.preventDefault();
                      void openUrl("https://discord.gg/Y8EMzETV2U")
                        .catch((error: unknown) => console.error("Unable to open the Fable Launcher support link", error));
                    }}
                  >
                    <CircleHelp size={16} aria-hidden="true" />
                    <span>{t("ui.joinDiscordSupport")}</span>
                  </a>
                </div>
                <div className="global-settings-group">
                  <h4>{t("ui.legal")}</h4>
                  <Button
                    type="button"
                    variant="secondary"
                    icon={<ExternalLink size={16} aria-hidden="true" />}
                    onClick={() => {
                      void openUrl("https://fablelauncher.lol/terms")
                        .catch((error: unknown) => console.error("Unable to open the Fable Launcher Terms of Service", error));
                    }}
                  >
                    {t("ui.termsOfService")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    icon={<ExternalLink size={16} aria-hidden="true" />}
                    onClick={() => {
                      void openUrl("https://fablelauncher.lol/privacy")
                        .catch((error: unknown) => console.error("Unable to open the Fable Launcher Privacy Policy", error));
                    }}
                  >
                    {t("ui.privacyPolicy")}
                  </Button>
                </div>
                <div id="settings-target-resetPreferences" role="group" aria-label={t("ui.resetPreferences")} tabIndex={-1} className="global-settings-group">
                  <h4>{t("ui.launcherPreferences")}</h4>
                  {resetConfirmation ? <div className="global-settings-confirmation" role="group" aria-label={t("ui.confirmResetSettings")}>
                    <div><strong>{t("ui.resetAllPreferencesQuestion")}</strong><small>{t("ui.resetDraftDescription")}</small></div>
                    <Button type="button" variant="danger" onClick={resetToDefaults}>{t("ui.resetDraft")}</Button>
                    <Button type="button" variant="secondary" onClick={() => setResetConfirmation(false)}>{t("ui.keepSettings")}</Button>
                  </div> : <SettingsRow title={t("ui.resetPreferences")} description={t("ui.resetPreferencesDescription")}>
                    <Button type="button" variant="danger" onClick={() => setResetConfirmation(true)}>{t("ui.resetSettings")}</Button>
                  </SettingsRow>}
                </div>
              </> : null}
            </div>)}
          </main>

          {error ? <p className="global-settings-error" role="alert">{error.values ? t(error.key, error.values) : t(error.key)}</p> : null}
          <footer className="global-settings-footer">
            <span className={dirty ? "is-dirty" : ""} role="status">{saving || trayHibernationSaving ? t("ui.savingChanges") : dirty ? t("ui.unsavedChanges") : t("ui.allChangesSaved")}</span>
            <div><Button type="button" variant="ghost" onClick={requestClose} disabled={saving || trayHibernationSaving}>{t("ui.cancel")}</Button><Button type="button" icon={<Check size={15} />} onClick={() => void save()} disabled={saving || trayHibernationSaving || configLoading || configLoadError || !dirty}>{saving ? t("ui.saving") : t("ui.saveChanges")}</Button></div>
          </footer>
        </div>
      </section>
      <Modal
        isOpen={deleteTarget !== null}
        title={t("ui.deleteInstance")}
        onClose={() => {
          if (deletingInstanceId === null) {
            setDeleteTarget(null);
            setDeleteError("");
          }
        }}
        className="global-settings-storage-delete-dialog"
      >
        <div className="global-settings-storage-delete-copy">
          <strong>{deleteTarget?.name}</strong>
          <p>{t("ui.deleteInstanceDirectoryIntro")}</p>
          <code>{deleteTarget?.gameDirectory}</code>
          <p>{t("ui.deleteInstanceWarning")}</p>
        </div>
        {deleteError ? <p className="global-settings-error" role="alert">{t(`storage.${deleteError}`)}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => { setDeleteTarget(null); setDeleteError(""); }} disabled={deletingInstanceId !== null}>{t("ui.cancel")}</Button>
          <Button type="button" variant="danger" icon={<Trash2 size={14} />} onClick={() => void confirmStorageDelete()} disabled={deletingInstanceId !== null} isLoading={deletingInstanceId !== null}>{t("ui.deleteInstance")}</Button>
        </div>
      </Modal>
    </div>,
    document.body,
  );
}
