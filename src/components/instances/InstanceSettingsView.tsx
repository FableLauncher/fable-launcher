// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Box, Cpu, FolderCog, Gamepad2, Monitor, Plus, Settings2, Terminal, Trash2, Wrench, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AnchoredSelect } from "../ui/AnchoredSelect";
import { Button } from "../ui/Button";
import { claimEscapeKeydown } from "../ui/escape";
import { loaderLabels } from "../../types/instance";
import { InstanceIconImage } from "./InstanceIconImage";
import type {
  EnvironmentVariable,
  Instance,
  InstanceSettings,
  InstanceSettingsUpdate,
  Loader,
  LoaderVersion,
  MinecraftVersionPolicy,
  JavaRuntime,
  MinecraftVersion,
  SystemMemory,
  WindowSettings,
} from "../../types/instance";

type SettingsCategory = "general" | "installation" | "window" | "java-memory" | "launch-hooks" | "legacy-options";

interface Draft {
  name: string;
  icon: string;
  minecraftVersion: string;
  versionPolicy: MinecraftVersionPolicy;
  loader: Loader;
  loaderVersion: string;
  javaPath: string;
  memoryMin: number;
  memoryMax: number;
  gameDirectory: string;
  jvmArgs: string[];
  settings: InstanceSettings;
}

interface InstanceSettingsViewProps {
  instance: Instance;
  focusIcon?: boolean;
  onBack: () => void;
  onSave: (id: string, settings: InstanceSettingsUpdate) => Promise<void>;
  onDelete: () => void;
  onShowToast: (message: string) => void;
}

const categories: SettingsCategory[] = ["general", "installation", "window", "java-memory", "launch-hooks", "legacy-options"];
const categoryIcons = {
  general: Settings2,
  installation: FolderCog,
  window: Monitor,
  "java-memory": Cpu,
  "launch-hooks": Terminal,
  "legacy-options": Gamepad2,
} satisfies Record<SettingsCategory, typeof Settings2>;
const categoryTranslationKeys: Record<SettingsCategory, { title: string; description: string }> = {
  general: { title: "settingsView.categories.general", description: "settingsView.categoryDescriptions.general" },
  installation: { title: "settingsView.categories.installation", description: "settingsView.categoryDescriptions.installation" },
  window: { title: "settingsView.categories.window", description: "settingsView.categoryDescriptions.window" },
  "java-memory": { title: "settingsView.categories.javaMemory", description: "settingsView.categoryDescriptions.javaMemory" },
  "launch-hooks": { title: "settingsView.categories.launchHooks", description: "settingsView.categoryDescriptions.launchHooks" },
  "legacy-options": { title: "settingsView.categories.legacyOptions", description: "settingsView.categoryDescriptions.legacyOptions" },
};

function isLoader(value: string): value is Loader {
  return value === "vanilla" || value === "fabric" || value === "forge" || value === "neoforge" || value === "quilt";
}

function defaultSettings(): InstanceSettings {
  return {
    window: {
      fullscreen: false,
      resolution: "auto",
      width: 1280,
      height: 720,
      launcherVisibility: "keep_open",
      discordRichPresence: false,
    },
    launchHooks: { enabled: false, preLaunch: "", wrapper: "", postExit: "" },
    environmentVariables: [],
  };
}

function createDraft(instance: Instance): Draft {
  const settings = instance.settings ?? defaultSettings();
  return {
    name: instance.name,
    icon: instance.icon ?? "",
    minecraftVersion: instance.minecraftVersion,
    versionPolicy: instance.versionPolicy,
    loader: instance.loader,
    loaderVersion: instance.loaderVersion ?? "",
    javaPath: instance.javaPath ?? "",
    memoryMin: instance.memoryMin,
    memoryMax: instance.memoryMax,
    gameDirectory: instance.gameDirectory,
    jvmArgs: [...instance.jvmArgs],
    settings: {
      ...settings,
      window: { ...settings.window },
      launchHooks: { ...settings.launchHooks },
      environmentVariables: settings.environmentVariables.map((variable) => ({ ...variable })),
    },
  };
}

export function InstanceSettingsView({ instance, focusIcon = false, onBack, onSave, onDelete }: InstanceSettingsViewProps) {
  const { t, i18n } = useTranslation("instances");
  const [category, setCategory] = useState<SettingsCategory>("general");
  const [draft, setDraft] = useState(() => createDraft(instance));
  const [runtimes, setRuntimes] = useState<JavaRuntime[]>([]);
  const [systemMemory, setSystemMemory] = useState<SystemMemory | null>(null);
  const [versions, setVersions] = useState<MinecraftVersion[]>([]);
  const [loaderVersions, setLoaderVersions] = useState<LoaderVersion[]>([]);
  const [loadingRuntime, setLoadingRuntime] = useState(false);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [loadingLoaderVersions, setLoadingLoaderVersions] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ key: string; values?: Record<string, string | number> } | null>(null);
  const [metadataRefresh, setMetadataRefresh] = useState(0);
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isManagedInstance = instance.managedInstance != null;
  const displayedVersion = draft.minecraftVersion || t("settingsView.installation.checkingOfficialVersion");
  const formatMemory = (value: number, maximumFractionDigits = 1) => new Intl.NumberFormat(i18n.language, { maximumFractionDigits }).format(value);
  const getLoaderName = (loader: Loader) => loader === "vanilla" ? t("settingsView.loaderNames.vanilla") : loaderLabels[loader];
  const translateError = (message: { key: string; values?: Record<string, string | number> }) => {
    const loader = message.values?.loader;
    return t(message.key, typeof loader === "string" && isLoader(loader)
      ? { ...message.values, loader: getLoaderName(loader) }
      : message.values ?? {});
  };

  const closeDialog = (force = false) => {
    if (closing || (saving && !force)) return;
    setClosing(true);
    closeTimer.current = setTimeout(onBack, 150);
  };

  useEffect(() => () => {
    if (closeTimer.current !== null) clearTimeout(closeTimer.current);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || saving || !claimEscapeKeydown(event)) return;
      closeDialog();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closing, saving]);

  useEffect(() => setDraft(createDraft(instance)), [instance]);

  useEffect(() => {
    if (instance.versionUpdateError) console.error("Minecraft version verification failed.", instance.versionUpdateError);
  }, [instance.versionUpdateError]);

  useEffect(() => {
    if (category !== "java-memory" || !isTauri()) return;
    let active = true;
    setLoadingRuntime(true);
    void Promise.all([invoke<JavaRuntime[]>("get_java_runtimes"), invoke<SystemMemory>("get_system_memory")])
      .then(([availableRuntimes, memory]) => {
        if (!active) return;
        setRuntimes(availableRuntimes);
        setSystemMemory(memory);
      })
      .catch((reason: unknown) => {
        if (active) {
          console.error("Unable to load Java runtime information.", reason);
          setError({ key: "settingsView.errors.loadJava" });
        }
      })
      .finally(() => { if (active) setLoadingRuntime(false); });
    return () => { active = false; };
  }, [category]);

  useEffect(() => {
    if (category !== "installation" || draft.loader === "vanilla" || !isTauri()) {
      setLoaderVersions([]);
      setLoadingLoaderVersions(false);
      if (draft.loader === "vanilla") setDraft((current) => ({ ...current, loaderVersion: "" }));
      return;
    }
    let active = true;
    setLoadingLoaderVersions(true);
    setError(null);
    void invoke<LoaderVersion[]>("get_loader_versions", {
      minecraftVersion: draft.minecraftVersion,
      loader: draft.loader,
      refresh: metadataRefresh > 0,
    })
      .then((available) => {
        if (!active) return;
        setLoaderVersions(available);
        setDraft((current) => ({
          ...current,
          loaderVersion: available.some((item) => item.version === current.loaderVersion)
            ? current.loaderVersion
            : available.find((item) => item.stable)?.version ?? available[0]?.version ?? "",
        }));
        if (available.length === 0) setError({
          key: "settingsView.errors.noLoaderVersions",
          values: { loader: draft.loader, minecraftVersion: draft.minecraftVersion },
        });
      })
      .catch((reason: unknown) => {
        if (active) {
          console.error("Unable to retrieve loader versions.", reason);
          setError({ key: "settingsView.errors.retrieveLoaderVersions", values: { loader: draft.loader } });
        }
      })
      .finally(() => { if (active) setLoadingLoaderVersions(false); });
    return () => { active = false; };
  }, [category, draft.minecraftVersion, draft.loader, metadataRefresh]);

  useEffect(() => {
    if (category !== "installation" || isManagedInstance || !isTauri()) return;
    let active = true;
    setLoadingVersions(true);
    setVersions([]);
    setLoaderVersions([]);
    setDraft((current) => ({ ...current, loaderVersion: "" }));
    void invoke<MinecraftVersion[]>("get_loader_minecraft_versions", { loader: draft.loader, includeSnapshots: true, refresh: metadataRefresh > 0 })
      .then((availableVersions) => {
        if (!active) return;
        setVersions(availableVersions);
        setDraft((current) => ({
          ...current,
          minecraftVersion: availableVersions.some((item) => item.id === current.minecraftVersion)
            ? current.minecraftVersion
            : availableVersions[0]?.id ?? "",
          loaderVersion: availableVersions.some((item) => item.id === current.minecraftVersion) ? current.loaderVersion : "",
        }));
      })
      .catch((reason: unknown) => {
        if (active) {
          console.error("Unable to load Minecraft versions.", reason);
          setError({ key: "settingsView.errors.loadMinecraftVersions" });
        }
      })
      .finally(() => { if (active) setLoadingVersions(false); });
    return () => { active = false; };
  }, [category, isManagedInstance, draft.loader, metadataRefresh]);

  const updateWindow = <Key extends keyof WindowSettings>(key: Key, value: WindowSettings[Key]) => {
    setDraft((current) => ({ ...current, settings: { ...current.settings, window: { ...current.settings.window, [key]: value } } }));
  };

  const updateHooks = (key: keyof InstanceSettings["launchHooks"], value: boolean | string) => {
    setDraft((current) => ({ ...current, settings: { ...current.settings, launchHooks: { ...current.settings.launchHooks, [key]: value } } }));
  };

  const updateEnvironmentVariable = (index: number, field: keyof EnvironmentVariable, value: string) => {
    setDraft((current) => ({
      ...current,
      settings: {
        ...current.settings,
        environmentVariables: current.settings.environmentVariables.map((variable, itemIndex) => itemIndex === index ? { ...variable, [field]: value } : variable),
      },
    }));
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(instance.id, {
        name: draft.name.trim(),
        icon: draft.icon.trim(),
        minecraftVersion: draft.versionPolicy === "pinned" ? draft.minecraftVersion : undefined,
        versionPolicy: draft.versionPolicy,
        loader: draft.loader,
        loaderVersion: draft.loader === "vanilla" ? null : draft.loaderVersion || null,
        javaPath: draft.javaPath || null,
        memoryMin: draft.memoryMin,
        memoryMax: draft.memoryMax,
        gameDirectory: draft.gameDirectory,
        jvmArgs: draft.jvmArgs.map((argument) => argument.trim()).filter(Boolean),
        settings: {
          ...draft.settings,
          environmentVariables: draft.settings.environmentVariables.filter((variable) => variable.key.trim()).map((variable) => ({ ...variable, key: variable.key.trim() })),
        },
      });
      closeDialog(true);
    } catch (reason) {
      console.error("Unable to save instance settings.", reason);
      setError({ key: "settingsView.errors.save" });
    } finally {
      setSaving(false);
    }
  };

  const setMemoryPreset = (preset: string) => {
    if (preset === "custom") return;
    const maximum = preset === "Auto"
      ? Math.min(systemMemory?.recommendedMaxMb ?? 4096, systemMemory ? Math.floor(systemMemory.totalBytes / (1024 * 1024)) : 4096)
      : Number(preset);
    setDraft((current) => ({ ...current, memoryMin: Math.min(current.memoryMin, maximum), memoryMax: maximum }));
  };

  const memoryPreset = draft.memoryMax === systemMemory?.recommendedMaxMb
    ? "Auto"
    : [2048, 4096, 6144, 8192].includes(draft.memoryMax) ? String(draft.memoryMax) : "custom";

  const shownVersionOptions = versions;
  const displayVersionType = (versionType: string) => versionType === "release"
    ? t("settingsView.installation.versionTypes.release")
    : versionType === "snapshot" ? t("settingsView.installation.versionTypes.snapshot") : versionType;

  const appShell = document.querySelector(".app-shell");

  return createPortal(
    <div className={`instance-settings-view${closing ? " is-closing" : ""}`} role="presentation" onClick={() => closeDialog()}>
      <div className="instance-settings-layout" role="dialog" aria-modal="true" aria-labelledby="instance-settings-dialog-title" onClick={(event) => event.stopPropagation()}>
        <aside className="instance-settings-sidebar">
          <div className="instance-settings-sidebar-heading">
            <h2 id="instance-settings-dialog-title">{t("settingsView.title")}</h2>
            <Button type="button" variant="ghost" icon={<X size={17} />} onClick={() => closeDialog()} disabled={saving} aria-label={t("settingsView.actions.close")} title={t("settingsView.actions.closeTitle")} />
          </div>
          <nav className="instance-settings-nav" aria-label={t("settingsView.navigation.categories")}>
            {categories.map((item) => {
              const Icon = categoryIcons[item];
                return <button key={item} type="button" className={category === item ? "active" : ""} aria-current={category === item ? "page" : undefined} onClick={() => { setCategory(item); setError(null); }}><Icon size={19} /><span>{t(categoryTranslationKeys[item].title)}</span></button>;
            })}
          </nav>
          <div className="instance-settings-sidebar-version"><span>{t("settingsView.installation.minecraftVersionWithValue", { version: displayedVersion })}</span><span>{getLoaderName(draft.loader)}{draft.loaderVersion ? ` ${draft.loaderVersion}` : ""}</span></div>
        </aside>

        <main className="instance-settings-main">
          <header className="instance-settings-category-heading">
            <h2>{t(categoryTranslationKeys[category].title)}</h2>
            <p>{t(categoryTranslationKeys[category].description)}</p>
          </header>
          <div className="instance-settings-panel" key={category}>
          {category === "general" ? <section className="instance-settings-section">
            <div className="instance-settings-general-identity">
                <label className="instance-settings-icon-field"><span>{t("settingsView.general.icon")}</span><div className="instance-settings-icon-preview"><Box size={46} strokeWidth={1.4} /><InstanceIconImage icon={draft.icon} /></div></label>
                <label className="instance-settings-name-field"><span>{t("settingsView.general.instanceName")}</span><input value={draft.name} maxLength={64} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></label>
            </div>
            <label><span>{t("settingsView.general.iconPathOrUrl")}</span><input autoFocus={focusIcon} value={draft.icon} onChange={(event) => setDraft((current) => ({ ...current, icon: event.target.value }))} placeholder={t("settingsView.general.optional")} /></label>
            <div className="instance-settings-action-section">
                <div className="instance-settings-subheading"><h4>{t("settingsView.general.actionsTitle")}</h4><p>{t("settingsView.general.actionsDescription")}</p></div>
              <div className="instance-settings-actions">
                  <button type="button" className="instance-settings-action-row" disabled title={t("settingsView.general.repairUnavailable")}><span className="instance-settings-action-icon repair"><Wrench size={20} /></span><span><strong>{t("settingsView.general.repair")}</strong><small>{t("settingsView.general.repairDescription")}</small></span></button>
                  <button type="button" className="instance-settings-action-row danger" onClick={onDelete}><span className="instance-settings-action-icon delete"><Trash2 size={20} /></span><span><strong>{t("settingsView.general.delete")}</strong><small>{t("settingsView.general.deleteDescription")}</small></span></button>
              </div>
            </div>
          </section> : null}

          {category === "installation" ? <section className="instance-settings-section">
            <h3>{t("settingsView.categories.installation")}</h3>
            <p className="instance-settings-note">{t("settingsView.installation.configurationNote")}</p>
            {isManagedInstance ? <>
                <label><span>{t("settingsView.installation.versionTracking")}</span><input value={instance.managedInstance === "latest_release" ? t("settingsView.versionPolicy.latestRelease") : t("settingsView.versionPolicy.latestSnapshot")} readOnly /></label>
                <p className="instance-settings-note">{t("settingsView.installation.managedInstanceNote")}</p>
                {instance.versionUpdateError || !instance.versionResolved ? <p className="instance-settings-note" role="status">{instance.versionUpdateError ? t("settingsView.installation.versionCheckFailed") : t("settingsView.installation.waitingForVerification")}</p> : null}
                <label><span>{t("settingsView.installation.minecraftVersion")}</span><input value={displayedVersion} readOnly /></label>
            </> : draft.loader === "vanilla" ? <>
                <label><span>{t("settingsView.installation.versionTracking")}</span><AnchoredSelect ariaLabel={t("settingsView.installation.versionTracking")} value={draft.versionPolicy} onValueChange={(value) => setDraft((current) => ({ ...current, versionPolicy: value as MinecraftVersionPolicy }))} options={[
                  { value: "latest_release", label: t("settingsView.versionPolicy.latestRelease") },
                  { value: "latest_snapshot", label: t("settingsView.versionPolicy.latestSnapshot") },
                  { value: "pinned", label: t("settingsView.versionPolicy.pinned") },
              ]} /></label>
              <p className="instance-settings-note">
                {draft.versionPolicy === "pinned"
                    ? t("settingsView.installationPolicy.pinnedNote")
                    : t("settingsView.installationPolicy.followsPolicy", { policy: t(draft.versionPolicy === "latest_release" ? "settingsView.installationPolicy.stableReleasesOnly" : "settingsView.installationPolicy.latestSnapshots") })}
              </p>
                {instance.versionUpdateError || !instance.versionResolved ? <p className="instance-settings-note" role="status">{instance.versionUpdateError ? t("settingsView.installation.versionCheckFailed") : t("settingsView.installation.waitingForVerification")}</p> : null}
            </> : null}
            {!isManagedInstance ? <label><span>{t("settingsView.installation.minecraftVersion")}</span><AnchoredSelect ariaLabel={t("settingsView.installation.minecraftVersion")} value={draft.minecraftVersion} onValueChange={(value) => setDraft((current) => ({ ...current, minecraftVersion: value, versionPolicy: "pinned", loaderVersion: "" }))} disabled={loadingVersions || versions.length === 0} options={[
                ...(loadingVersions ? [{ value: instance.minecraftVersion, label: t("settingsView.installation.loadingVersions") }] : []),
                ...shownVersionOptions.map((version) => ({ value: version.id, label: t("settingsView.installation.versionOption", { id: version.id, versionType: displayVersionType(version.versionType) }) })),
            ]} /></label> : null}
            <label><span>{t("settingsView.installation.modLoader")}</span><AnchoredSelect ariaLabel={t("settingsView.installation.modLoader")} value={draft.loader} disabled={isManagedInstance} onValueChange={(value) => setDraft((current) => ({ ...current, loader: value as Loader, versionPolicy: value === "vanilla" ? current.versionPolicy : "pinned", loaderVersion: "" }))} options={[
                { value: "vanilla", label: getLoaderName("vanilla") }, { value: "fabric", label: loaderLabels.fabric }, { value: "forge", label: loaderLabels.forge }, { value: "neoforge", label: loaderLabels.neoforge }, { value: "quilt", label: loaderLabels.quilt },
            ]} /></label>
            {draft.loader !== "vanilla" ? <label><span>{t("settingsView.installation.loaderVersion")}</span><AnchoredSelect ariaLabel={t("settingsView.installation.loaderVersion")} value={draft.loaderVersion} onValueChange={(value) => setDraft((current) => ({ ...current, loaderVersion: value }))} disabled={loadingLoaderVersions || loaderVersions.length === 0} placeholder={loadingLoaderVersions ? t("settingsView.installation.loadingCompatibleVersions") : t("settingsView.installation.noCompatibleVersions")} options={[
                ...loaderVersions.map((version) => ({ value: version.version, label: t("settingsView.installation.loaderVersionOption", { version: version.version, stability: t(version.stable ? "settingsView.installation.stability.stable" : "settingsView.installation.stability.beta") }) })),
            ]} /></label> : null}
            <p className="instance-settings-note">{t("settingsView.installation.versionSelectionNote")}</p>
            {!loadingVersions && versions.length === 0 ? <p className="instance-settings-note">{t("settingsView.installation.metadataUnavailable")}</p> : null}
          </section> : null}

          {category === "window" ? <section className="instance-settings-section">
            <h3>{t("settingsView.categories.window")}</h3>
            <p className="instance-settings-note">{t("settingsView.window.savedOnlyNote")}</p>
            <label className="instance-settings-toggle"><span>{t("settingsView.window.fullscreen")}</span><input type="checkbox" checked={draft.settings.window.fullscreen} onChange={(event) => updateWindow("fullscreen", event.target.checked)} /></label>
            <label><span>{t("settingsView.window.resolution")}</span><AnchoredSelect ariaLabel={t("settingsView.window.resolution")} value={draft.settings.window.resolution} onValueChange={(value) => updateWindow("resolution", value as WindowSettings["resolution"])} options={[
              { value: "auto", label: t("settingsView.window.auto") }, { value: "854x480", label: "854 × 480" }, { value: "1280x720", label: "1280 × 720" }, { value: "1366x768", label: "1366 × 768" }, { value: "1920x1080", label: "1920 × 1080" }, { value: "2560x1440", label: "2560 × 1440" }, { value: "custom", label: t("settingsView.window.custom") },
            ]} /></label>
            {draft.settings.window.resolution === "custom" ? <div className="instance-settings-inline">
              <label><span>{t("settingsView.window.width")}</span><input type="number" min="320" max="7680" value={draft.settings.window.width} onChange={(event) => updateWindow("width", Number(event.target.value))} /></label>
              <label><span>{t("settingsView.window.height")}</span><input type="number" min="240" max="4320" value={draft.settings.window.height} onChange={(event) => updateWindow("height", Number(event.target.value))} /></label>
            </div> : null}
            <label><span>{t("settingsView.window.launcherVisibilitySavedOnly")}</span><AnchoredSelect ariaLabel={t("settingsView.window.launcherVisibility")} value={draft.settings.window.launcherVisibility} onValueChange={(value) => updateWindow("launcherVisibility", value as WindowSettings["launcherVisibility"])} options={[
              { value: "keep_open", label: t("settingsView.window.keepLauncherOpen") }, { value: "minimize", label: t("settingsView.window.minimizeLauncher") }, { value: "restore_after_exit", label: t("settingsView.window.restoreAfterExit") },
            ]} /></label>
            <label className="instance-settings-toggle unavailable"><span>{t("settingsView.window.discordRichPresence")} <small>{t("settingsView.window.unavailable")}</small></span><input type="checkbox" checked={false} disabled readOnly /></label>
          </section> : null}

          {category === "java-memory" ? <section className="instance-settings-section">
            <h3>{t("settingsView.categories.javaMemory")}</h3>
            <label><span>{t("settingsView.java.javaRuntime")}</span><AnchoredSelect ariaLabel={t("settingsView.java.javaRuntime")} value={draft.javaPath} onValueChange={(value) => setDraft((current) => ({ ...current, javaPath: value }))} disabled={loadingRuntime} options={[
              { value: "", label: t("settingsView.java.automaticSelection") },
              ...(draft.javaPath && !runtimes.some((runtime) => runtime.path === draft.javaPath) ? [{ value: draft.javaPath, label: t("settingsView.java.currentlySelected", { path: draft.javaPath }) }] : []),
              ...runtimes.map((runtime) => ({ value: runtime.path, label: t("settingsView.java.runtimeVersion", { major: runtime.majorVersion, vendor: runtime.vendor }) })),
            ]} /></label>
            {loadingRuntime ? <p className="instance-settings-note">{t("settingsView.java.detectingRuntimes")}</p> : null}
            {systemMemory ? <p className="instance-settings-note">{t("settingsView.java.systemMemory", { total: formatMemory(systemMemory.totalBytes / (1024 ** 3)), recommended: formatMemory(systemMemory.recommendedMaxMb / 1024, 0) })}</p> : null}
            <p className="instance-settings-note">{t("settingsView.java.customPathUnavailable")}</p>
            {runtimes.find((runtime) => runtime.path === draft.javaPath) ? <p className="instance-settings-note">{t("settingsView.java.runtimeDetails", { major: runtimes.find((runtime) => runtime.path === draft.javaPath)?.majorVersion, architecture: runtimes.find((runtime) => runtime.path === draft.javaPath)?.architecture, vendor: runtimes.find((runtime) => runtime.path === draft.javaPath)?.vendor })}</p> : null}
            <label><span>{t("settingsView.java.ramPreset")}</span><AnchoredSelect ariaLabel={t("settingsView.java.ramPreset")} value={memoryPreset} onValueChange={setMemoryPreset} options={[
              { value: "Auto", label: t("settingsView.java.auto") },
              { value: "2048", label: "2 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 2048 * 1024 * 1024) },
              { value: "4096", label: "4 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 4096 * 1024 * 1024) },
              { value: "6144", label: "6 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 6144 * 1024 * 1024) },
              { value: "8192", label: "8 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 8192 * 1024 * 1024) },
              { value: "custom", label: t("settingsView.java.customMemory", { memoryMax: draft.memoryMax }) },
            ]} /></label>
            <div className="memory-fields">
              <label><span>{t("settingsView.java.minimumRam")}</span><input type="number" min="512" step="256" value={draft.memoryMin} onChange={(event) => setDraft((current) => ({ ...current, memoryMin: Number(event.target.value) }))} /></label>
              <label><span>{t("settingsView.java.maximumRam")}</span><input type="number" min="512" step="256" max={systemMemory ? Math.floor(systemMemory.totalBytes / (1024 * 1024)) : undefined} value={draft.memoryMax} onChange={(event) => setDraft((current) => ({ ...current, memoryMax: Number(event.target.value) }))} /></label>
            </div>
            <label><span>{t("settingsView.java.jvmArguments")}</span><textarea rows={4} value={draft.jvmArgs.join("\n")} onChange={(event) => setDraft((current) => ({ ...current, jvmArgs: event.target.value.split(/\r?\n/) }))} /></label>
            <div className="instance-settings-subsection">
              <div className="instance-settings-subheading"><h4>{t("settingsView.java.environmentVariables")}</h4><Button type="button" variant="secondary" icon={<Plus size={14} />} onClick={() => setDraft((current) => ({ ...current, settings: { ...current.settings, environmentVariables: [...current.settings.environmentVariables, { key: "", value: "" }] } }))}>{t("settingsView.actions.add")}</Button></div>
              <p className="instance-settings-note">{t("settingsView.java.environmentVariablesSavedOnly")}</p>
              {draft.settings.environmentVariables.map((variable, index) => <div className="instance-environment-row" key={`${index}-${variable.key}`}>
                <input aria-label={t("settingsView.java.environmentVariableName")} placeholder="KEY" value={variable.key} onChange={(event) => updateEnvironmentVariable(index, "key", event.target.value)} />
                <input aria-label={t("settingsView.java.environmentVariableValue")} placeholder={t("settingsView.java.valuePlaceholder")} value={variable.value} onChange={(event) => updateEnvironmentVariable(index, "value", event.target.value)} />
                <button type="button" className="icon-button" aria-label={t("settingsView.java.removeEnvironmentVariable")} onClick={() => setDraft((current) => ({ ...current, settings: { ...current.settings, environmentVariables: current.settings.environmentVariables.filter((_, itemIndex) => itemIndex !== index) } }))}><Trash2 size={15} /></button>
              </div>)}
            </div>
          </section> : null}

          {category === "launch-hooks" ? <section className="instance-settings-section">
            <h3>{t("settingsView.categories.launchHooks")}</h3>
            <p className="instance-settings-warning">{t("settingsView.launchHooks.warning")}</p>
            <label className="instance-settings-toggle unavailable"><span>{t("settingsView.launchHooks.enable")} <small>{t("settingsView.launchHooks.executionUnavailable")}</small></span><input type="checkbox" checked={draft.settings.launchHooks.enabled} onChange={(event) => updateHooks("enabled", event.target.checked)} /></label>
            <label><span>{t("settingsView.launchHooks.preLaunch")}</span><textarea rows={2} value={draft.settings.launchHooks.preLaunch} onChange={(event) => updateHooks("preLaunch", event.target.value)} /></label>
            <label><span>{t("settingsView.launchHooks.wrapper")}</span><textarea rows={2} value={draft.settings.launchHooks.wrapper} onChange={(event) => updateHooks("wrapper", event.target.value)} /></label>
            <label><span>{t("settingsView.launchHooks.postExit")}</span><textarea rows={2} value={draft.settings.launchHooks.postExit} onChange={(event) => updateHooks("postExit", event.target.value)} /></label>
          </section> : null}

          {category === "legacy-options" ? <section className="instance-settings-section">
            <h3>{t("settingsView.categories.legacyOptions")}</h3>
            <div className="empty-state"><h4>{t("settingsView.legacyOptions.emptyTitle")}</h4><p>{t("settingsView.legacyOptions.emptyDescription")}</p></div>
          </section> : null}

          {error ? <p className="instance-form-error" role="alert">{translateError(error)} <button type="button" onClick={() => { setError(null); setMetadataRefresh((value) => value + 1); }}>{t("settingsView.actions.retry")}</button></p> : null}
          </div>
          <footer className="instance-settings-footer">
            <Button type="button" variant="ghost" onClick={() => closeDialog()} disabled={saving}>{t("settingsView.actions.cancel")}</Button>
            <Button type="button" variant="primary" onClick={() => void save()} disabled={saving}>{saving ? t("settingsView.actions.saving") : t("settingsView.actions.save")}</Button>
          </footer>
        </main>
      </div>
    </div>,
    appShell ?? document.body,
  );
}
