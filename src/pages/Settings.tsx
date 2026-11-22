// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bell,
  Blocks,
  Check,
  ChevronRight,
  CircleHelp,
  Cpu,
  Download,
  Gamepad2,
  HardDrive,
  Info,
  Palette,
  RefreshCw,
  Search,
  Settings2,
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
import { JavaManager } from "../components/settings/JavaManager";
import { InstanceIconImage } from "../components/instances/InstanceIconImage";
import { Modal } from "../components/ui/Modal";
import fableLogoUrl from "../../src-tauri/icons/128x128.png";
import { APP_VERSION } from "../config/appVersion.ts";
import { applyAppearancePreset, DEFAULT_LAUNCHER_PREFERENCES, validateAppearancePreferences, validateMemoryDefaults, type LauncherPreferences } from "../features/settings/preferences";
import { formatStorageBytes, sortStorageInstances, type StorageSortDirection, type StorageSortField } from "../features/settings/storage";
import { formatDownloadProgress } from "../features/updates/model";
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
  | "Discord"
  | "Updates"
  | "Advanced"
  | "About";

export interface SettingsDraft {
  preferences: LauncherPreferences;
  preferredMinecraftVersion: string;
  preferredJavaPath: string;
  preferredJavaSource: JavaSource;
}

interface SettingsProps {
  isOpen: boolean;
  preferences: LauncherPreferences;
  innoUpdate: InnoUpdateProgress;
  onCheckInnoUpdates: () => Promise<InnoUpdateProgress>;
  onPreviewAppearance: (preferences: LauncherPreferences) => void;
  onDiscardAppearancePreview: () => void;
  onClose: () => void;
  onSave: (draft: SettingsDraft) => Promise<LauncherPreferences>;
  onShowToast: (message: string) => void;
  onDeleteInstance: (id: string) => Promise<void>;
}

const categories: { name: SettingsCategory; icon: typeof Blocks }[] = [
  { name: "Minecraft", icon: Blocks },
  { name: "Java & Memory", icon: Cpu },
  { name: "Downloads", icon: Download },
  { name: "Storage", icon: HardDrive },
  { name: "Appearance", icon: Palette },
  { name: "Application Behavior", icon: Gamepad2 },
  { name: "Notifications", icon: Bell },
  { name: "Discord", icon: Gamepad2 },
  { name: "Updates", icon: Download },
  { name: "Advanced", icon: Settings2 },
  { name: "About", icon: Info },
];

const descriptions: Record<SettingsCategory, string> = {
  Minecraft: "Defaults used when creating a new Vanilla instance.",
  "Java & Memory": "Choose a runtime and set memory defaults for new instances.",
  Downloads: "Control concurrency for launcher-managed downloads.",
  Storage: "Review filesystem capacity and the space used by each Minecraft instance.",
  Appearance: "Customize accent elements, density, and motion. Primary buttons stay green.",
  "Application Behavior": "Configure how Fable behaves around game sessions and closing.",
  Notifications: "Choose which in-app launcher alerts are shown.",
  Discord: "Manage the activity shared with Discord Rich Presence.",
  Updates: "Choose automatic update behavior and check for updates manually.",
  Advanced: "Reset saved launcher preferences.",
  About: "App version, build, and update settings",
};

const searchableSettings: { label: string; category: SettingsCategory; terms: string }[] = [
  { label: "Preferred Minecraft release", category: "Minecraft", terms: "version release new instances" },
  { label: "Default instance directory", category: "Minecraft", terms: "minecraft game folder path" },
  { label: "Default loader", category: "Minecraft", terms: "vanilla fabric forge loader coming soon" },
  { label: "Preferred Java runtime", category: "Java & Memory", terms: "java executable runtime detect install" },
  { label: "Default memory allocation", category: "Java & Memory", terms: "ram heap minimum maximum" },
  { label: "Concurrent downloads", category: "Downloads", terms: "parallel limit speed retry" },
  { label: "Device storage and instance sizes", category: "Storage", terms: "disk capacity used available drive files delete instance" },
  { label: "Accent color", category: "Appearance", terms: "red green purple blue custom color selection focus" },
  { label: "Button color", category: "Appearance", terms: "green primary action fixed buttons" },
  { label: "Interface scale and density", category: "Appearance", terms: "compact comfortable spacious size cards presets contrast" },
  { label: "Animations and tooltips", category: "Appearance", terms: "motion accessibility reduced off" },
  { label: "Minimize to tray", category: "Application Behavior", terms: "close hide tray" },
  { label: "Minimize when Minecraft launches", category: "Application Behavior", terms: "game restore launcher" },
  { label: "Automatically open instance console", category: "Application Behavior", terms: "minecraft launch logs console output" },
  { label: "Toast and error notifications", category: "Notifications", terms: "alerts success download update" },
  { label: "Discord Rich Presence", category: "Discord", terms: "activity presence game privacy" },
  { label: "Automatic updates", category: "Updates", terms: "download install automatic consent" },
  { label: "Automatic update checks", category: "Updates", terms: "startup scheduled manual check" },
  { label: "Reset preferences", category: "Advanced", terms: "defaults troubleshoot" },
  { label: "Application version", category: "About", terms: "support licences acknowledgements" },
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

function SettingsRow({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return <div className="global-settings-row">
    <div className="global-settings-row-copy"><strong>{title}</strong><small>{description}</small></div>
    <div className="global-settings-row-control">{children}</div>
  </div>;
}

function describeUpdateStatus(status: string) {
  switch (status) {
    case "idle": return "Not checked";
    case "checking": return "Checking for updates...";
    case "upToDate": return "Up to date";
    case "updateAvailable": return "Update available";
    case "downloading": return "Downloading update...";
    case "verifying": return "Verifying update...";
    case "preparingInstall": return "Preparing update...";
    case "installing": return "Installing update...";
    case "restarting": return "Restarting Fable Launcher...";
    case "completed": return "Completed";
    case "manualInstallationRequired": return "Unavailable for this installation";
    case "failed": return "Needs attention";
    default: return status;
  }
}

function describeUpdaterAvailability(status: string, desktop: boolean) {
  if (!desktop) return "Desktop app required";
  if (status === "manualInstallationRequired") return "Unavailable for this installation";
  if (status === "failed") return "Check failed";
  if (status === "idle") return "Not checked";
  return "Available";
}

function describeUpdateProgress(progress: InnoUpdateProgress) {
  if (progress.status === "downloading") {
    const speed = progress.bytesPerSecond === null
      ? ""
      : ` · ${(progress.bytesPerSecond / 1_000_000).toFixed(1)} MB/s`;
    const percentage = progress.totalBytes === null || progress.percentage === null
      ? ""
      : ` · ${progress.percentage}%`;
    return `Downloading update... ${formatDownloadProgress(progress.downloadedBytes, progress.totalBytes)}${speed}${percentage}`;
  }
  if (progress.status === "checking") return "Checking for updates...";
  if (progress.status === "verifying") return "Verifying update...";
  if (progress.status === "preparingInstall") return "Preparing update...";
  if (progress.status === "installing") return "Installing update...";
  if (progress.status === "restarting") return "Restarting Fable Launcher...";
  return progress.message ?? describeUpdateStatus(progress.status);
}

export function Settings({
  isOpen,
  preferences,
  innoUpdate,
  onCheckInnoUpdates,
  onPreviewAppearance,
  onDiscardAppearancePreview,
  onClose,
  onSave,
  onShowToast,
  onDeleteInstance,
}: SettingsProps) {
  const [category, setCategory] = useState<SettingsCategory>("Minecraft");
  const [draft, setDraft] = useState<SettingsDraft>(() => makeDraft(preferences));
  const [initialDraft, setInitialDraft] = useState<SettingsDraft>(() => makeDraft(preferences));
  const [search, setSearch] = useState("");
  const [searchResultsOpen, setSearchResultsOpen] = useState(false);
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
  const [discordPresenceStatus, setDiscordPresenceStatus] = useState("Checking");
  const [saving, setSaving] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState("");
  const [resetConfirmation, setResetConfirmation] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchAnchorRef = useRef<HTMLLabelElement>(null);
  const searchResultsRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const initialJson = JSON.stringify(initialDraft);
  const draftJson = JSON.stringify(draft);
  const dirty = initialJson !== draftJson;

  const refreshStorage = useCallback(async () => {
    if (!isTauri()) {
      setStorageError("Storage information is available in the desktop app.");
      return;
    }
    setStorageLoading(true);
    setStorageError("");
    try {
      setStorageReport(await invoke<StorageReport>("get_storage_report"));
    } catch (reason) {
      console.error("Unable to load launcher storage information.", reason);
      setStorageError(typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "Unable to load storage information.");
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
      setDeleteError(typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "Unable to delete this instance.");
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
    setCategory("Minecraft");
    setSearch("");
    setError("");
    setCheckingInnoUpdates(false);
    setInnoCheckError("");
    setApplicationInfo(null);
    setApplicationInfoError("");
    setConfigLoadError(false);
    const base = makeDraft(preferences);
    setDraft(base);
    setInitialDraft(base);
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
        setError(typeof reason === "string" ? reason : "Some settings could not be loaded.");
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
      setError(typeof reason === "string" ? reason : "Saved settings could not be loaded. Close Settings and retry before saving.");
    }).finally(() => {
      if (active) setConfigLoading(false);
    });

    void invoke<MinecraftVersion[]>("get_minecraft_versions", { includeSnapshots: false })
      .then((available) => { if (active) setVersions(available); })
      .catch((reason: unknown) => {
        if (active) setError(typeof reason === "string" ? reason : "Unable to load official Minecraft releases.");
      })
      .finally(() => { if (active) setVersionsLoading(false); });
    void invoke<ApplicationInfo>("get_application_info").then((info) => {
      if (active) setApplicationInfo(info);
    }).catch((reason: unknown) => {
      if (active) {
        console.error("Unable to read application system information.", reason);
        setApplicationInfoError("System information is unavailable.");
      }
    });
    void invoke<string>("get_discord_presence_status").then((status) => {
      if (active) setDiscordPresenceStatus(status);
    }).catch((reason: unknown) => {
      if (active) {
        console.warn("Unable to read Discord Rich Presence status.", reason);
        setDiscordPresenceStatus("Unavailable");
      }
    });
    return () => { active = false; };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && category === "Storage") void refreshStorage();
  }, [isOpen, category, refreshStorage]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (closing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (searchResultsOpen) {
          setSearchResultsOpen(false);
          searchRef.current?.focus();
        } else {
          requestClose();
        }
      } else if (event.key === "/" && !(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]',
        )).filter((element) => element.offsetParent !== null);
        if (searchResultsOpen && closeRef.current) {
          const closeIndex = focusable.indexOf(closeRef.current);
          const resultOptions = Array.from(searchResultsRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
          if (closeIndex >= 0) focusable.splice(closeIndex + 1, 0, ...resultOptions);
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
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
    const query = search.trim().toLowerCase();
    if (!query) return [];
    return searchableSettings.filter((item) => `${item.label} ${item.category} ${item.terms}`.toLowerCase().includes(query));
  }, [search]);

  const close = () => {
    if (closing) return;
    setSearch("");
    setSearchResultsOpen(false);
    setSearchResultsOpen(false);
    setError("");
    if (dialogRef.current?.contains(document.activeElement)) {
      if (previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
      else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }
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

  function requestClose() {
    if (saving || closing) return;
    if (dirty && !window.confirm("Discard your unsaved settings changes?")) return;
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

  const checkForLauncherUpdates = async () => {
    if (checkingInnoUpdates || innoUpdate.status === "checking") return;
    setCheckingInnoUpdates(true);
    setInnoCheckError("");
    try {
      const result = await onCheckInnoUpdates();
      if (result.status === "failed" || result.status === "manualInstallationRequired") {
        setInnoCheckError(result.message ?? "Unable to check for launcher updates.");
      }
    } catch (reason) {
      setInnoCheckError(typeof reason === "string" ? reason : "Unable to check for launcher updates.");
    } finally {
      setCheckingInnoUpdates(false);
    }
  };

  const chooseDirectory = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: "Choose default Minecraft directory" });
      if (typeof selected === "string") updatePreferences("defaultMinecraftDirectory", selected);
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to select the Minecraft directory.");
    }
  };

  const save = async () => {
    setError("");
    const minimum = draft.preferences.defaultMemoryMinMb;
    const maximum = draft.preferences.defaultMemoryMaxMb;
    const recommended = systemMemory?.recommendedMaxMb ?? maximum;
    if (!validateMemoryDefaults(minimum, maximum, recommended)) {
      setCategory("Java & Memory");
      setError(`Choose a minimum of at least 512 MB and a maximum no greater than ${recommended} MB.`);
      return;
    }
    if (!validateAppearancePreferences(draft.preferences)) {
      setCategory("Appearance");
      setError("Choose a valid six-digit accent color and an interface scale between 80% and 120%.");
      return;
    }
    setSaving(true);
    try {
      const savedPreferences = await onSave(draft);
      const savedDraft = { ...draft, preferences: savedPreferences };
      setDraft(savedDraft);
      setInitialDraft(savedDraft);
      onShowToast("Launcher settings saved.");
      close();
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to save launcher settings.");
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
    setError("");
  };

  if (!isOpen) return null;
  const appShell = document.querySelector(".app-shell");
  if (!appShell) return null;

  const filteredSections = categories.filter(({ name }) => name === category);
  const SelectedIcon = categoryIcons[category];

  return createPortal(
    <div className={`global-settings-backdrop${closing ? " is-closing" : ""}`} aria-hidden={closing || undefined} onMouseDown={(event) => {
      if (event.target === event.currentTarget) requestClose();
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
            <h2 id="global-settings-title">Settings</h2>
            <span>Launcher preferences</span>
          </div>
          <nav aria-label="Settings categories">
            {categories.map(({ name, icon: Icon }) => <button
              key={name}
              type="button"
              className={category === name ? "active" : ""}
              aria-current={category === name ? "page" : undefined}
              onClick={() => { setCategory(name); setError(""); }}
            ><Icon size={16} /><span>{name}</span></button>)}
          </nav>
          <p className="global-settings-sidebar-note">Accounts and profiles are available from the profile menu.</p>
        </aside>

        <div className="global-settings-content">
          <header className="global-settings-header">
            <div className="global-settings-heading">
              <span className="global-settings-heading-icon"><SelectedIcon size={17} /></span>
              <div><h3>{category}</h3><p>{descriptions[category]}</p></div>
            </div>
            <label ref={searchAnchorRef} className="global-settings-search">
              <Search size={15} aria-hidden="true" />
              <input
                ref={searchRef}
                value={search}
                aria-controls="global-settings-search-results"
                aria-expanded={searchResultsOpen && Boolean(search.trim())}
                onFocus={() => setSearchResultsOpen(Boolean(search.trim()))}
                onChange={(event) => {
                  const value = event.target.value;
                  setSearch(value);
                  setSearchResultsOpen(Boolean(value.trim()));
                }}
                placeholder="Search settings"
                aria-label="Search settings"
              />
              {search ? <button type="button" aria-label="Clear settings search" onClick={() => { setSearch(""); setSearchResultsOpen(false); }}><X size={14} /></button> : <kbd>/</kbd>}
            </label>
            <button ref={closeRef} className="global-settings-close" type="button" aria-label="Close settings" title="Close settings" onClick={requestClose}><X size={17} /></button>
          </header>

          <AnchoredPopover
            anchorRef={searchAnchorRef}
            open={isOpen && searchResultsOpen && Boolean(search.trim())}
            onClose={() => setSearchResultsOpen(false)}
            onEscape={() => { setSearchResultsOpen(false); searchRef.current?.focus(); }}
            className="global-settings-search-popover"
          >
          {search ? <div ref={searchResultsRef} id="global-settings-search-results" className="global-settings-search-results" role="listbox" aria-label="Matching settings">
            <span className="global-settings-search-caption">{searchResults.length ? `${searchResults.length} matching settings` : "No matching settings"}</span>
            {searchResults.map((result) => <button
              key={result.label}
              type="button"
              role="option"
              aria-selected={category === result.category}
              onClick={() => { setCategory(result.category); setError(""); }}
            ><span><strong>{result.label}</strong><small>{result.category}</small></span><ChevronRight size={15} /></button>)}
          </div> : null}
          </AnchoredPopover>

          <main className="global-settings-scroll" key={category}>
            {filteredSections.map(({ name }) => <div className="global-settings-section" key={name}>
              {name === "Minecraft" ? <>
                <div className="global-settings-group">
                  <h4>New instances</h4>
                  <SettingsRow title="Preferred Minecraft release" description="Used for new instances. Managed Latest Release and Latest Snapshot instances track Mojang automatically.">
                    <AnchoredSelect ariaLabel="Preferred Minecraft release" value={draft.preferredMinecraftVersion} disabled={configLoading || Boolean(configLoadError) || versionsLoading || versions.length === 0} onValueChange={(value) => setDraft((current) => ({ ...current, preferredMinecraftVersion: value }))} placeholder="Latest available release" options={versions.map((version) => ({ value: version.id, label: version.id }))} />
                  </SettingsRow>
                  <SettingsRow title="Default game directory" description="Applies only to future instances. Existing folders are not moved.">
                    <div className="global-settings-path-control">
                      <span title={draft.preferences.defaultMinecraftDirectory ?? "Fable-managed instance folders"}>{draft.preferences.defaultMinecraftDirectory ?? "Fable-managed"}</span>
                      {draft.preferences.defaultMinecraftDirectory ? <button type="button" className="global-settings-quiet-button" onClick={() => updatePreferences("defaultMinecraftDirectory", null)}>Reset</button> : null}
                      <Button type="button" variant="secondary" onClick={() => void chooseDirectory()}>Choose</Button>
                    </div>
                  </SettingsRow>
                  <p className="global-settings-note">Vanilla is the supported global default. Choosing a different loader for new instances is not available yet.</p>
                </div>
              </> : null}

              {name === "Java & Memory" ? <>
                <div className="global-settings-group">
                  {configLoading || configLoadError ? <p className="global-settings-note">{configLoading ? "Loading saved Java preferences…" : "Java preferences are unavailable until saved settings load."}</p> : <JavaManager
                    runtimes={javaRuntimes}
                    loading={javaLoading}
                    preferredJavaPath={draft.preferredJavaPath}
                    source={draft.preferredJavaSource}
                    onRefresh={async () => setJavaRuntimes(await invoke<JavaRuntime[]>("get_java_runtimes"))}
                    onPreferredJavaChange={async (path) => setDraft((current) => ({ ...current, preferredJavaPath: path }))}
                    onSourceChange={async (source) => setDraft((current) => ({ ...current, preferredJavaSource: source }))}
                  />}
                </div>
                <div className="global-settings-group">
                  <h4>Default memory for new instances</h4>
                  <p className="global-settings-note">{systemMemory ? `System memory ${(systemMemory.totalBytes / 1024 ** 3).toFixed(1)} GB. Recommended maximum ${(systemMemory.recommendedMaxMb / 1024).toFixed(1)} GB.` : "Detecting available system memory."}</p>
                  <div className="global-settings-fields">
                    <label><span>Minimum heap (MB)</span><input type="number" min="512" step="256" value={draft.preferences.defaultMemoryMinMb} onChange={(event) => updatePreferences("defaultMemoryMinMb", Number(event.target.value))} /></label>
                    <label><span>Maximum heap (MB)</span><input type="number" min="512" step="256" max={systemMemory?.recommendedMaxMb} value={draft.preferences.defaultMemoryMaxMb} onChange={(event) => updatePreferences("defaultMemoryMaxMb", Number(event.target.value))} /></label>
                  </div>
                  <p className="global-settings-note">Existing instance memory settings are unchanged. Custom JVM arguments remain per-instance in Instance Settings.</p>
                </div>
              </> : null}

              {name === "Downloads" ? <div className="global-settings-group">
                <h4>Download concurrency</h4>
                <SettingsRow title="Simultaneous downloads" description="Applies to new Minecraft and Modrinth download batches.">
                  <AnchoredSelect ariaLabel="Simultaneous downloads" value={String(draft.preferences.maxParallelDownloads)} onValueChange={(value) => updatePreferences("maxParallelDownloads", Number(value))} options={[1, 2, 4, 6, 8, 12, 16].map((count) => ({ value: String(count), label: `${count} at a time` }))} />
                </SettingsRow>
                <p className="global-settings-note">Download speed limits and retry counts are not configurable. Integrity verification, retries, progress reporting, and cancellation continue to use the launcher's safe download workflow.</p>
              </div> : null}

              {name === "Storage" ? <>
                <div className="global-settings-group">
                  <div className="global-settings-storage-heading">
                    <h4>Device Storage</h4>
                    <Button type="button" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => void refreshStorage()} disabled={storageLoading}>
                      {storageLoading ? "Refreshing…" : "Refresh"}
                    </Button>
                  </div>
                  {storageLoading && !storageReport ? <p className="global-settings-note" role="status">Reading filesystem capacity and calculating instance sizes…</p> : null}
                  {storageError ? <p className="global-settings-error" role="alert">{storageError}</p> : null}
                  {storageReport?.volumes.length ? <div className="global-settings-storage-volumes">
                    {storageReport.volumes.map((volume) => {
                      const usagePercent = volume.totalBytes && volume.usedBytes !== null
                        ? Math.min(100, Math.max(0, (volume.usedBytes / volume.totalBytes) * 100))
                        : null;
                      const totalLabel = volume.totalBytes === null ? "Unavailable" : formatStorageBytes(volume.totalBytes);
                      return <section className="global-settings-storage-volume" key={volume.id}>
                        <div className="global-settings-storage-volume-heading">
                          <strong>{volume.mountPoint}</strong>
                          <span>{usagePercent === null ? "Usage unavailable" : `${Math.round(usagePercent)}% used`}</span>
                        </div>
                        {usagePercent === null ? <p className="global-settings-note">{volume.error ?? "Filesystem capacity is unavailable."}</p> : <div
                          className="global-settings-storage-bar"
                          role="img"
                          aria-label={`${Math.round(usagePercent)}% of ${totalLabel} used`}
                        ><span style={{ width: `${usagePercent}%` }} /></div>}
                        <div className="global-settings-storage-stats">
                          <div><span>Total Storage</span><strong>{volume.totalBytes === null ? "Unavailable" : formatStorageBytes(volume.totalBytes)}</strong></div>
                          <div><span>Used</span><strong>{volume.usedBytes === null ? "Unavailable" : formatStorageBytes(volume.usedBytes)}</strong></div>
                          <div><span>Available</span><strong>{volume.availableBytes === null ? "Unavailable" : formatStorageBytes(volume.availableBytes)}</strong></div>
                        </div>
                      </section>;
                    })}
                  </div> : !storageLoading && !storageError ? <p className="global-settings-note">Filesystem capacity is unavailable.</p> : null}
                </div>

                <div className="global-settings-group global-settings-storage-instances">
                  <div className="global-settings-storage-heading">
                    <h4>Your Instances</h4>
                    <span>{storageReport?.instances.length ?? 0} {storageReport?.instances.length === 1 ? "instance" : "instances"}</span>
                  </div>
                  {storageLoading && !storageReport ? <p className="global-settings-note" role="status">Calculating instance sizes…</p> : null}
                  {sortedStorageInstances.length ? <div className="global-settings-storage-table-wrap">
                    <table className="global-settings-storage-table">
                      <thead><tr>
                        <th scope="col"><button type="button" onClick={() => sortStorageBy("name")} aria-label={`Sort by name ${storageSort.field === "name" && storageSort.direction === "asc" ? "descending" : "ascending"}`}>Instance</button></th>
                        <th scope="col">Version / Loader</th>
                        <th scope="col"><button type="button" onClick={() => sortStorageBy("size")} aria-label={`Sort by size ${storageSort.field === "size" && storageSort.direction === "desc" ? "ascending" : "descending"}`}>Instance Size {storageSort.field === "size" ? (storageSort.direction === "desc" ? "↓" : "↑") : ""}</button></th>
                        <th scope="col">Action</th>
                      </tr></thead>
                      <tbody>{sortedStorageInstances.map((instance) => <tr key={instance.id}>
                        <td>
                          <div className="global-settings-storage-instance">
                            <span className="global-settings-storage-instance-icon"><InstanceIconImage icon={instance.icon} fallback={<Blocks size={18} aria-hidden="true" />} /></span>
                            <span><strong>{instance.name}</strong><small title={instance.gameDirectory}>{instance.gameDirectory}</small></span>
                          </div>
                        </td>
                        <td>{instance.minecraftVersion || "Version unavailable"}<small className="global-settings-storage-loader">{instance.loader}</small></td>
                        <td className="global-settings-storage-size" title={instance.sizeError ?? undefined}>{instance.sizeBytes === null ? "Unable to calculate" : formatStorageBytes(instance.sizeBytes)}<small>{instance.volumeId ? `Drive ${instance.volumeId}` : "Drive unavailable"}</small></td>
                        <td><Button type="button" variant="danger" icon={<Trash2 size={14} />} disabled={deletingInstanceId !== null} onClick={() => { setDeleteTarget(instance); setDeleteError(""); }}>Delete</Button></td>
                      </tr>)}</tbody>
                    </table>
                  </div> : !storageLoading && !storageError ? <p className="global-settings-note">No Minecraft instances are currently managed by Fable.</p> : null}
                  <p className="global-settings-note">Instance size includes files within each instance game directory. Linked files and shared files outside that directory are not counted.</p>
                </div>
              </> : null}

              {name === "Appearance" ? <div className="global-settings-group">
                <h4>Quick presets</h4>
                <div className="global-settings-preset-grid">
                  {([
                    ["default", "Default", "Balanced spacing and motion"],
                    ["compact", "Compact", "Denser layout, smaller cards"],
                    ["spacious", "Spacious", "More room around content"],
                    ["high_contrast", "High contrast", "Clearer borders and focus"],
                  ] as const).map(([value, label, hint]) => <button key={value} type="button" className={draft.preferences.appearancePreset === value ? "selected" : ""} aria-pressed={draft.preferences.appearancePreset === value} onClick={() => updatePreferenceBatch(applyAppearancePreset(draft.preferences, value))}>
                    <span>{label}</span><small>{hint}</small>
                  </button>)}
                </div>
                <h4>Fine tune</h4>
                <SettingsRow title="Accent Color" description="Used for selected navigation, tabs, filters, toggles, and focus indicators.">
                  <input className="global-settings-color" type="color" value={draft.preferences.customAccentColor} aria-label="Custom accent color" onChange={(event) => updatePreferences("customAccentColor", event.target.value)} />
                </SettingsRow>
                <SettingsRow title="Button Color" description="Primary action buttons always stay green, regardless of the Accent Color.">
                  <span className="global-settings-fixed-color" aria-label="Button color: Green">
                    <span aria-hidden="true" />
                    Green
                  </span>
                </SettingsRow>
                <SettingsRow title="Interface scale" description="Scales launcher text and rem-based spacing.">
                  <div className="global-settings-range"><input type="range" min="80" max="120" step="5" value={draft.preferences.interfaceScalePercent} aria-label="Interface scale" onChange={(event) => updatePreferences("interfaceScalePercent", Number(event.target.value))} /><output>{draft.preferences.interfaceScalePercent}%</output></div>
                </SettingsRow>
                <SettingsRow title="Density" description="Adjusts spacing in the Library and settings panels.">
                  <AnchoredSelect ariaLabel="Density" value={draft.preferences.densityPreset} onValueChange={(value) => updatePreferences("densityPreset", value as LauncherPreferences["densityPreset"])} options={[
                    { value: "compact", label: "Compact" }, { value: "comfortable", label: "Comfortable" }, { value: "spacious", label: "Spacious" },
                  ]} />
                </SettingsRow>
                <SettingsRow title="Library card size" description="Changes instance card width, artwork size, and how many cards fit in a row.">
                  <AnchoredSelect ariaLabel="Library card size" value={draft.preferences.libraryCardSize} onValueChange={(value) => updatePreferences("libraryCardSize", value as LauncherPreferences["libraryCardSize"])} options={[
                    { value: "small", label: "Small" }, { value: "medium", label: "Medium" }, { value: "large", label: "Large" },
                  ]} />
                </SettingsRow>
                <SettingsRow title="Sidebar tooltips" description="Show labels when hovering or focusing sidebar icons.">
                  <Toggle checked={draft.preferences.showTooltips} onChange={(checked) => updatePreferences("showTooltips", checked)} label="Sidebar tooltips" />
                </SettingsRow>
                <SettingsRow title="Animation intensity" description="Reduced and Off both respect reduced-motion preferences.">
                  <AnchoredSelect ariaLabel="Animation intensity" value={draft.preferences.animationIntensity} onValueChange={(value) => {
                    const intensity = value as LauncherPreferences["animationIntensity"];
                    updatePreferenceBatch({ animationIntensity: intensity, reducedMotion: intensity !== "full" });
                  }} options={[{ value: "full", label: "Full" }, { value: "reduced", label: "Reduced" }, { value: "off", label: "Off" }]} />
                </SettingsRow>
              </div> : null}

              {name === "Application Behavior" ? <div className="global-settings-group">
                <h4>Window and game behavior</h4>
                <SettingsRow title="Minimize to tray on close" description="Keep Fable running in the system tray when closing the window.">
                  <Toggle checked={draft.preferences.minimizeToTrayOnClose} onChange={(checked) => updatePreferences("minimizeToTrayOnClose", checked)} label="Minimize to tray on close" />
                </SettingsRow>
                <SettingsRow title="Minimize when Minecraft launches" description="Hide Fable after the game process starts successfully.">
                  <Toggle checked={draft.preferences.minimizeToTrayOnMinecraftLaunch} onChange={(checked) => updatePreferences("minimizeToTrayOnMinecraftLaunch", checked)} label="Minimize when Minecraft launches" />
                </SettingsRow>
                <SettingsRow title="Automatically open instance console" description="Automatically open the console window when a Minecraft instance launches.">
                  <Toggle checked={draft.preferences.automaticallyOpenInstanceConsole} onChange={(checked) => updatePreferences("automaticallyOpenInstanceConsole", checked)} label="Automatically open instance console" />
                </SettingsRow>
                <SettingsRow title="Restore after Minecraft closes" description="Restore the launcher if it was hidden when the game started.">
                  <Toggle checked={draft.preferences.restoreLauncherWhenMinecraftCloses} onChange={(checked) => updatePreferences("restoreLauncherWhenMinecraftCloses", checked)} label="Restore after Minecraft closes" />
                </SettingsRow>
                <p className="global-settings-note">Windows startup registration, start-minimized, window-state restoration, and launch confirmations are not currently supported.</p>
              </div> : null}

              {name === "Notifications" ? <div className="global-settings-group">
                <h4>In-app notifications</h4>
                <SettingsRow title="Toast notifications" description="Show transient launcher alerts.">
                  <Toggle checked={draft.preferences.toastNotificationsEnabled} onChange={(checked) => updatePreferences("toastNotificationsEnabled", checked)} label="Toast notifications" />
                </SettingsRow>
                <SettingsRow title="Success notifications" description="Completed installations and operations.">
                  <Toggle checked={draft.preferences.showSuccessNotifications} onChange={(checked) => updatePreferences("showSuccessNotifications", checked)} label="Success notifications" />
                </SettingsRow>
                <SettingsRow title="Update notifications" description="Available content and launcher update alerts.">
                  <Toggle checked={draft.preferences.showUpdateNotifications} onChange={(checked) => updatePreferences("showUpdateNotifications", checked)} label="Update notifications" />
                </SettingsRow>
                <SettingsRow title="Download notifications" description="Download failures and cancellations.">
                  <Toggle checked={draft.preferences.showDownloadNotifications} onChange={(checked) => updatePreferences("showDownloadNotifications", checked)} label="Download notifications" />
                </SettingsRow>
                <SettingsRow title="Error notifications" description="Installation, update, and launch failures.">
                  <Toggle checked={draft.preferences.showErrorNotifications} onChange={(checked) => updatePreferences("showErrorNotifications", checked)} label="Error notifications" />
                </SettingsRow>
                <p className="global-settings-note">Toast duration and notification sounds are not configurable.</p>
              </div> : null}

              {name === "Discord" ? <div className="global-settings-group">
                <h4>Rich Presence</h4>
                <SettingsRow title="Show Fable activity" description="Share launcher activity with Discord while the desktop client is running.">
                  <Toggle checked={draft.preferences.discordRichPresenceEnabled} onChange={(checked) => updatePreferences("discordRichPresenceEnabled", checked)} label="Discord Rich Presence" />
                </SettingsRow>
                <div className="global-settings-status"><span>Status</span><strong>{discordPresenceStatus}</strong></div>
                <p className="global-settings-note">Game activity is shown only for Minecraft processes launched by Fable. Per-field activity controls are not currently available.</p>
              </div> : null}

              {name === "Updates" ? <div className="global-settings-group">
                <h4>Launcher updates</h4>
                <div className="global-settings-status"><span>Build channel</span><strong>{APP_VERSION.beta ? "Beta" : "Stable"}</strong></div>
                <div className="global-settings-status"><span>Updater</span><strong>{describeUpdaterAvailability(innoUpdate.status, isTauri())}</strong></div>
                <div className="global-settings-status"><span>Update status</span><strong>{describeUpdateStatus(innoUpdate.status)}</strong></div>
                <SettingsRow title="Automatically check for updates" description="Check when Fable starts and every six hours. Manual checks remain available when this is off.">
                  <Toggle checked={draft.preferences.automaticUpdateChecksEnabled} onChange={(checked) => updatePreferences("automaticUpdateChecksEnabled", checked)} label="Automatically check for updates" />
                </SettingsRow>
                {["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status)
                  ? <p className="global-settings-note" role="status">{describeUpdateProgress(innoUpdate)}</p>
                  : null}
                {innoUpdate.availableVersion ? <p className="global-settings-note" role="status">Version {innoUpdate.availableVersion} is available.</p> : null}
                {innoUpdate.status === "upToDate" ? <p className="global-settings-note" role="status">{innoUpdate.message ?? "You're using the latest version."}</p> : null}
                {innoUpdate.status === "manualInstallationRequired" && innoUpdate.message ? <p className="global-settings-note" role="status">{innoUpdate.message}</p> : null}
                {innoUpdate.status === "failed" && innoUpdate.message ? <p className="global-settings-error" role="alert">{innoUpdate.message}</p> : null}
                {innoCheckError ? <p className="global-settings-error" role="alert">{innoCheckError}</p> : null}
                <div className="global-settings-update-actions">
                  <p className="global-settings-note">Updates download and verify before the launcher closes to install and restart.</p>
                  <Button type="button" variant="secondary" onClick={() => void checkForLauncherUpdates()} disabled={checkingInnoUpdates || ["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status)}>
                    {checkingInnoUpdates || innoUpdate.status === "checking" ? "Checking for updates..." : "Check for updates"}
                  </Button>
                </div>
              </div> : null}

              {name === "Advanced" ? <div className="global-settings-group">
                <h4>Launcher preferences</h4>
                {resetConfirmation ? <div className="global-settings-confirmation" role="group" aria-label="Confirm reset settings">
                  <div><strong>Reset all launcher preferences?</strong><small>This changes the draft only. Save changes to apply it; Cancel discards it.</small></div>
                  <Button type="button" variant="danger" onClick={resetToDefaults}>Reset draft</Button>
                  <Button type="button" variant="secondary" onClick={() => setResetConfirmation(false)}>Keep settings</Button>
                </div> : <SettingsRow title="Reset preferences" description="Restore appearance, download, Java, notification, and behavior defaults. Instances and accounts are preserved.">
                  <Button type="button" variant="danger" onClick={() => setResetConfirmation(true)}>Reset settings</Button>
                </SettingsRow>}
                <p className="global-settings-note">Log-level controls, bundled diagnostic tools, and cache cleanup are not available in this build.</p>
              </div> : null}

              {name === "About" ? <div className="global-settings-group global-settings-about">
                <section className="global-settings-about-info" aria-label="Application information">
                  <div className="global-settings-about-column">
                    <div className="global-settings-about-value"><span>Version</span><strong>{APP_VERSION.version}</strong></div>
                    <div className="global-settings-about-value"><span>Operating system</span><strong>{applicationInfo?.osVersion ?? (applicationInfoError || !isTauri() ? "Unavailable" : "Detecting...")}</strong></div>
                  </div>
                  <div className="global-settings-about-column">
                    <div className="global-settings-about-value"><span>Build channel</span><strong>{APP_VERSION.beta ? "Beta" : "Stable"}</strong></div>
                    <div className="global-settings-about-value"><span>Architecture</span><strong>{applicationInfo?.architecture ?? (applicationInfoError || !isTauri() ? "Unavailable" : "Detecting...")}</strong></div>
                    <img className="global-settings-about-logo" src={fableLogoUrl} alt="Fable Launcher" />
                  </div>
                </section>
                {applicationInfoError ? <p className="global-settings-note" role="status">{applicationInfoError}</p> : null}
                <section className="global-settings-about-updates" aria-label="Launcher updates">
                  <h4>Launcher updates</h4>
                  <div className="global-settings-status"><span>Status</span><strong>{describeUpdateStatus(innoUpdate.status)}</strong></div>
                  {["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status)
                    ? <p className="global-settings-note" role="status">{describeUpdateProgress(innoUpdate)}</p>
                    : null}
                  {innoUpdate.availableVersion ? <p role="status">Version {innoUpdate.availableVersion} is available.</p> : null}
                  {innoUpdate.status === "upToDate" ? <p role="status">You're using the latest version.</p> : null}
                  {innoUpdate.status === "failed" && innoUpdate.message ? <p className="global-settings-error" role="alert">{innoUpdate.message}</p> : null}
                  {innoCheckError ? <p className="global-settings-error" role="alert">{innoCheckError}</p> : null}
                  <Button type="button" variant="secondary" onClick={() => void checkForLauncherUpdates()} disabled={checkingInnoUpdates || ["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status)}>
                    {checkingInnoUpdates || innoUpdate.status === "checking" ? "Checking for updates..." : "Check for updates"}
                  </Button>
                </section>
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
                  <span>Join our Discord server for Support</span>
                </a>
              </div> : null}
            </div>)}
          </main>

          {error ? <p className="global-settings-error" role="alert">{error}</p> : null}
          <footer className="global-settings-footer">
            <span className={dirty ? "is-dirty" : ""} role="status">{saving ? "Saving changes…" : dirty ? "Unsaved changes" : "All changes saved"}</span>
            <div><Button type="button" variant="ghost" onClick={requestClose} disabled={saving}>Cancel</Button><Button type="button" icon={<Check size={15} />} onClick={() => void save()} disabled={saving || configLoading || configLoadError || !dirty}>{saving ? "Saving…" : "Save changes"}</Button></div>
          </footer>
        </div>
      </section>
      <Modal
        isOpen={deleteTarget !== null}
        title="Delete Instance"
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
          <p>This permanently deletes the instance and its local files in:</p>
          <code>{deleteTarget?.gameDirectory}</code>
          <p>Worlds, mods, resource packs, shaders, configurations, and screenshots stored in this directory will be deleted. This action may be irreversible.</p>
        </div>
        {deleteError ? <p className="global-settings-error" role="alert">{deleteError}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => { setDeleteTarget(null); setDeleteError(""); }} disabled={deletingInstanceId !== null}>Cancel</Button>
          <Button type="button" variant="danger" icon={<Trash2 size={14} />} onClick={() => void confirmStorageDelete()} disabled={deletingInstanceId !== null} isLoading={deletingInstanceId !== null}>Delete Instance</Button>
        </div>
      </Modal>
    </div>,
    document.body,
  );
}
