// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Box, Cpu, FolderCog, Gamepad2, Monitor, Plus, Settings2, Terminal, Trash2, Wrench, X } from "lucide-react";
import { AnchoredSelect } from "../ui/AnchoredSelect";
import { Button } from "../ui/Button";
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

type SettingsCategory = "General" | "Installation" | "Window" | "Java & Memory" | "Launch Hooks" | "Legacy Options";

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

const categories: SettingsCategory[] = ["General", "Installation", "Window", "Java & Memory", "Launch Hooks", "Legacy Options"];
const categoryIcons = {
  General: Settings2,
  Installation: FolderCog,
  Window: Monitor,
  "Java & Memory": Cpu,
  "Launch Hooks": Terminal,
  "Legacy Options": Gamepad2,
} satisfies Record<SettingsCategory, typeof Settings2>;
const categoryDescriptions: Record<SettingsCategory, string> = {
  General: "Instance name, icon and actions",
  Installation: "Minecraft version and mod loader",
  Window: "Window size and launch behavior",
  "Java & Memory": "Runtime, memory allocation and JVM options",
  "Launch Hooks": "Commands and environment configuration",
  "Legacy Options": "Additional compatibility settings",
};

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
  const [category, setCategory] = useState<SettingsCategory>("General");
  const [draft, setDraft] = useState(() => createDraft(instance));
  const [runtimes, setRuntimes] = useState<JavaRuntime[]>([]);
  const [systemMemory, setSystemMemory] = useState<SystemMemory | null>(null);
  const [versions, setVersions] = useState<MinecraftVersion[]>([]);
  const [loaderVersions, setLoaderVersions] = useState<LoaderVersion[]>([]);
  const [loadingRuntime, setLoadingRuntime] = useState(false);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [loadingLoaderVersions, setLoadingLoaderVersions] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metadataRefresh, setMetadataRefresh] = useState(0);
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isManagedInstance = instance.managedInstance != null;
  const displayedVersion = draft.minecraftVersion || "Checking official version";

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
      if (event.key === "Escape" && !saving) {
        event.preventDefault();
        closeDialog();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closing, saving]);

  useEffect(() => setDraft(createDraft(instance)), [instance]);

  useEffect(() => {
    if (category !== "Java & Memory" || !isTauri()) return;
    let active = true;
    setLoadingRuntime(true);
    void Promise.all([invoke<JavaRuntime[]>("get_java_runtimes"), invoke<SystemMemory>("get_system_memory")])
      .then(([availableRuntimes, memory]) => {
        if (!active) return;
        setRuntimes(availableRuntimes);
        setSystemMemory(memory);
      })
      .catch((reason: unknown) => {
        if (active) setError(typeof reason === "string" ? reason : "Unable to load Java runtime information.");
      })
      .finally(() => { if (active) setLoadingRuntime(false); });
    return () => { active = false; };
  }, [category]);

  useEffect(() => {
    if (category !== "Installation" || draft.loader === "vanilla" || !isTauri()) {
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
        if (available.length === 0) setError(`No compatible ${draft.loader} versions exist for Minecraft ${draft.minecraftVersion}.`);
      })
      .catch((reason: unknown) => {
        if (active) setError(typeof reason === "string" ? reason : `Unable to retrieve ${draft.loader} versions.`);
      })
      .finally(() => { if (active) setLoadingLoaderVersions(false); });
    return () => { active = false; };
  }, [category, draft.minecraftVersion, draft.loader, metadataRefresh]);

  useEffect(() => {
    if (category !== "Installation" || isManagedInstance || !isTauri()) return;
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
        if (active) setError(typeof reason === "string" ? reason : "Unable to load Minecraft versions.");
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
      setError(typeof reason === "string" ? reason : "Unable to save instance settings.");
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

  const appShell = document.querySelector(".app-shell");

  return createPortal(
    <div className={`instance-settings-view${closing ? " is-closing" : ""}`} role="presentation" onClick={() => closeDialog()}>
      <div className="instance-settings-layout" role="dialog" aria-modal="true" aria-labelledby="instance-settings-dialog-title" onClick={(event) => event.stopPropagation()}>
        <aside className="instance-settings-sidebar">
          <div className="instance-settings-sidebar-heading">
            <h2 id="instance-settings-dialog-title">Instance Settings</h2>
            <Button type="button" variant="ghost" icon={<X size={17} />} onClick={() => closeDialog()} disabled={saving} aria-label="Close instance settings" title="Close" />
          </div>
          <nav className="instance-settings-nav" aria-label="Instance settings categories">
            {categories.map((item) => {
              const Icon = categoryIcons[item];
              return <button key={item} type="button" className={category === item ? "active" : ""} aria-current={category === item ? "page" : undefined} onClick={() => { setCategory(item); setError(null); }}><Icon size={19} /><span>{item}</span></button>;
            })}
          </nav>
          <div className="instance-settings-sidebar-version"><span>Minecraft {displayedVersion}</span><span>{loaderLabels[draft.loader]}{draft.loaderVersion ? ` ${draft.loaderVersion}` : ""}</span></div>
        </aside>

        <main className="instance-settings-main">
          <header className="instance-settings-category-heading">
            <h2>{category}</h2>
            <p>{categoryDescriptions[category]}</p>
          </header>
          <div className="instance-settings-panel" key={category}>
          {category === "General" ? <section className="instance-settings-section">
            <div className="instance-settings-general-identity">
              <label className="instance-settings-icon-field"><span>Icon</span><div className="instance-settings-icon-preview"><Box size={46} strokeWidth={1.4} /><InstanceIconImage icon={draft.icon} /></div></label>
              <label className="instance-settings-name-field"><span>Instance Name</span><input value={draft.name} maxLength={64} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></label>
            </div>
            <label><span>Instance icon path or URL</span><input autoFocus={focusIcon} value={draft.icon} onChange={(event) => setDraft((current) => ({ ...current, icon: event.target.value }))} placeholder="Optional" /></label>
            <div className="instance-settings-action-section">
              <div className="instance-settings-subheading"><h4>Instance Actions</h4><p>Repair or delete this instance. These actions cannot be undone.</p></div>
              <div className="instance-settings-actions">
                <button type="button" className="instance-settings-action-row" disabled title="Repair is not implemented yet"><span className="instance-settings-action-icon repair"><Wrench size={20} /></span><span><strong>Repair Instance</strong><small>Fix corrupted files and download missing assets</small></span></button>
                <button type="button" className="instance-settings-action-row danger" onClick={onDelete}><span className="instance-settings-action-icon delete"><Trash2 size={20} /></span><span><strong>Delete Instance</strong><small>Permanently remove this instance and its files</small></span></button>
              </div>
            </div>
          </section> : null}

          {category === "Installation" ? <section className="instance-settings-section">
            <h3>Installation</h3>
            <p className="instance-settings-note">Changing Minecraft or loader configuration does not delete files, but marks this instance uninstalled. Reinstall to apply the selected Minecraft and loader versions.</p>
            {isManagedInstance ? <>
              <label><span>Version tracking</span><input value={instance.managedInstance === "latest_release" ? "Latest stable release" : "Latest official snapshot"} readOnly /></label>
              <p className="instance-settings-note">This default instance always follows the official Minecraft manifest. New game files are installed only when you choose Install or Repair.</p>
              {instance.versionUpdateError || !instance.versionResolved ? <p className="instance-settings-note" role="status">{instance.versionUpdateError ?? "Waiting for official version verification."}</p> : null}
              <label><span>Minecraft Version</span><input value={displayedVersion} readOnly /></label>
            </> : draft.loader === "vanilla" ? <>
              <label><span>Version tracking</span><AnchoredSelect ariaLabel="Version tracking" value={draft.versionPolicy} onValueChange={(value) => setDraft((current) => ({ ...current, versionPolicy: value as MinecraftVersionPolicy }))} options={[
                { value: "latest_release", label: "Latest stable release" },
                { value: "latest_snapshot", label: "Latest snapshot" },
                { value: "pinned", label: "Manually pinned" },
              ]} /></label>
              <p className="instance-settings-note">
                {draft.versionPolicy === "pinned"
                  ? "This instance keeps the Minecraft version selected below."
                  : `This instance follows ${draft.versionPolicy === "latest_release" ? "stable releases only" : "the latest snapshots"}. New game files are installed only when you choose Install or Repair.`}
              </p>
              {instance.versionUpdateError || !instance.versionResolved ? <p className="instance-settings-note" role="status">{instance.versionUpdateError ?? "Waiting for official version verification."}</p> : null}
            </> : null}
            {!isManagedInstance ? <label><span>Minecraft Version</span><AnchoredSelect ariaLabel="Minecraft version" value={draft.minecraftVersion} onValueChange={(value) => setDraft((current) => ({ ...current, minecraftVersion: value, versionPolicy: "pinned", loaderVersion: "" }))} disabled={loadingVersions || versions.length === 0} options={[
              ...(loadingVersions ? [{ value: instance.minecraftVersion, label: "Loading versions…" }] : []),
              ...shownVersionOptions.map((version) => ({ value: version.id, label: `${version.id} · ${version.versionType}` })),
            ]} /></label> : null}
            <label><span>Mod Loader</span><AnchoredSelect ariaLabel="Mod loader" value={draft.loader} disabled={isManagedInstance} onValueChange={(value) => setDraft((current) => ({ ...current, loader: value as Loader, versionPolicy: value === "vanilla" ? current.versionPolicy : "pinned", loaderVersion: "" }))} options={[
              { value: "vanilla", label: "Vanilla" }, { value: "fabric", label: "Fabric" }, { value: "forge", label: "Forge" }, { value: "neoforge", label: "NeoForge" }, { value: "quilt", label: "Quilt" },
            ]} /></label>
            {draft.loader !== "vanilla" ? <label><span>Loader Version</span><AnchoredSelect ariaLabel="Loader version" value={draft.loaderVersion} onValueChange={(value) => setDraft((current) => ({ ...current, loaderVersion: value }))} disabled={loadingLoaderVersions || loaderVersions.length === 0} placeholder={loadingLoaderVersions ? "Loading compatible versions…" : "No compatible versions"} options={[
              ...loaderVersions.map((version) => ({ value: version.version, label: `${version.version}${version.stable ? " · Stable" : " · Beta"}` })),
            ]} /></label> : null}
            <p className="instance-settings-note">Selecting a Minecraft version pins this instance to that version. Historical releases are included where available. Local versions are not enumerated by the current metadata provider.</p>
            {!loadingVersions && versions.length === 0 ? <p className="instance-settings-note">Version metadata is currently unavailable.</p> : null}
          </section> : null}

          {category === "Window" ? <section className="instance-settings-section">
            <h3>Window</h3>
            <p className="instance-settings-note">These preferences are saved per instance but are not yet applied during launch.</p>
            <label className="instance-settings-toggle"><span>Fullscreen</span><input type="checkbox" checked={draft.settings.window.fullscreen} onChange={(event) => updateWindow("fullscreen", event.target.checked)} /></label>
            <label><span>Resolution</span><AnchoredSelect ariaLabel="Resolution" value={draft.settings.window.resolution} onValueChange={(value) => updateWindow("resolution", value as WindowSettings["resolution"])} options={[
              { value: "auto", label: "Auto" }, { value: "854x480", label: "854 × 480" }, { value: "1280x720", label: "1280 × 720" }, { value: "1366x768", label: "1366 × 768" }, { value: "1920x1080", label: "1920 × 1080" }, { value: "2560x1440", label: "2560 × 1440" }, { value: "custom", label: "Custom" },
            ]} /></label>
            {draft.settings.window.resolution === "custom" ? <div className="instance-settings-inline">
              <label><span>Width</span><input type="number" min="320" max="7680" value={draft.settings.window.width} onChange={(event) => updateWindow("width", Number(event.target.value))} /></label>
              <label><span>Height</span><input type="number" min="240" max="4320" value={draft.settings.window.height} onChange={(event) => updateWindow("height", Number(event.target.value))} /></label>
            </div> : null}
            <label><span>Launcher visibility · Saved only</span><AnchoredSelect ariaLabel="Launcher visibility" value={draft.settings.window.launcherVisibility} onValueChange={(value) => updateWindow("launcherVisibility", value as WindowSettings["launcherVisibility"])} options={[
              { value: "keep_open", label: "Keep launcher open" }, { value: "minimize", label: "Minimize/hide launcher" }, { value: "restore_after_exit", label: "Restore after game exits" },
            ]} /></label>
            <label className="instance-settings-toggle unavailable"><span>Discord Rich Presence <small>Unavailable</small></span><input type="checkbox" checked={false} disabled readOnly /></label>
          </section> : null}

          {category === "Java & Memory" ? <section className="instance-settings-section">
            <h3>Java &amp; Memory</h3>
            <label><span>Java Runtime</span><AnchoredSelect ariaLabel="Java runtime" value={draft.javaPath} onValueChange={(value) => setDraft((current) => ({ ...current, javaPath: value }))} disabled={loadingRuntime} options={[
              { value: "", label: "Automatic selection" },
              ...(draft.javaPath && !runtimes.some((runtime) => runtime.path === draft.javaPath) ? [{ value: draft.javaPath, label: `Currently selected · ${draft.javaPath}` }] : []),
              ...runtimes.map((runtime) => ({ value: runtime.path, label: `Java ${runtime.majorVersion} · ${runtime.vendor}` })),
            ]} /></label>
            {loadingRuntime ? <p className="instance-settings-note">Detecting Java runtimes…</p> : null}
            {systemMemory ? <p className="instance-settings-note">System memory: {(systemMemory.totalBytes / (1024 ** 3)).toFixed(1)} GB · Recommended maximum: {Math.floor(systemMemory.recommendedMaxMb / 1024)} GB</p> : null}
            <p className="instance-settings-note">Custom Java path browsing is unavailable. Choose a detected runtime; its version and architecture are verified by the existing detector.</p>
            {runtimes.find((runtime) => runtime.path === draft.javaPath) ? <p className="instance-settings-note">Java {runtimes.find((runtime) => runtime.path === draft.javaPath)?.majorVersion} · {runtimes.find((runtime) => runtime.path === draft.javaPath)?.architecture} · {runtimes.find((runtime) => runtime.path === draft.javaPath)?.vendor}</p> : null}
            <label><span>RAM Preset</span><AnchoredSelect ariaLabel="RAM preset" value={memoryPreset} onValueChange={setMemoryPreset} options={[
              { value: "Auto", label: "Auto" },
              { value: "2048", label: "2 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 2048 * 1024 * 1024) },
              { value: "4096", label: "4 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 4096 * 1024 * 1024) },
              { value: "6144", label: "6 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 6144 * 1024 * 1024) },
              { value: "8192", label: "8 GB", disabled: Boolean(systemMemory && systemMemory.totalBytes < 8192 * 1024 * 1024) },
              { value: "custom", label: `Custom · ${draft.memoryMax} MB` },
            ]} /></label>
            <div className="memory-fields">
              <label><span>Minimum RAM (MB)</span><input type="number" min="512" step="256" value={draft.memoryMin} onChange={(event) => setDraft((current) => ({ ...current, memoryMin: Number(event.target.value) }))} /></label>
              <label><span>Maximum RAM (MB)</span><input type="number" min="512" step="256" max={systemMemory ? Math.floor(systemMemory.totalBytes / (1024 * 1024)) : undefined} value={draft.memoryMax} onChange={(event) => setDraft((current) => ({ ...current, memoryMax: Number(event.target.value) }))} /></label>
            </div>
            <label><span>JVM Arguments · one per line</span><textarea rows={4} value={draft.jvmArgs.join("\n")} onChange={(event) => setDraft((current) => ({ ...current, jvmArgs: event.target.value.split(/\r?\n/) }))} /></label>
            <div className="instance-settings-subsection">
              <div className="instance-settings-subheading"><h4>Environment Variables</h4><Button type="button" variant="secondary" icon={<Plus size={14} />} onClick={() => setDraft((current) => ({ ...current, settings: { ...current.settings, environmentVariables: [...current.settings.environmentVariables, { key: "", value: "" }] } }))}>Add</Button></div>
              <p className="instance-settings-note">Saved only; variables are not passed to Minecraft.</p>
              {draft.settings.environmentVariables.map((variable, index) => <div className="instance-environment-row" key={`${index}-${variable.key}`}>
                <input aria-label="Environment variable name" placeholder="KEY" value={variable.key} onChange={(event) => updateEnvironmentVariable(index, "key", event.target.value)} />
                <input aria-label="Environment variable value" placeholder="Value" value={variable.value} onChange={(event) => updateEnvironmentVariable(index, "value", event.target.value)} />
                <button type="button" className="icon-button" aria-label="Remove environment variable" onClick={() => setDraft((current) => ({ ...current, settings: { ...current.settings, environmentVariables: current.settings.environmentVariables.filter((_, itemIndex) => itemIndex !== index) } }))}><Trash2 size={15} /></button>
              </div>)}
            </div>
          </section> : null}

          {category === "Launch Hooks" ? <section className="instance-settings-section">
            <h3>Launch Hooks</h3>
            <p className="instance-settings-warning">Commands are stored as configuration only and will never be executed. Hook execution is unavailable.</p>
            <label className="instance-settings-toggle unavailable"><span>Enable custom launch hooks <small>Execution unavailable</small></span><input type="checkbox" checked={draft.settings.launchHooks.enabled} onChange={(event) => updateHooks("enabled", event.target.checked)} /></label>
            <label><span>Pre-launch command · saved only</span><textarea rows={2} value={draft.settings.launchHooks.preLaunch} onChange={(event) => updateHooks("preLaunch", event.target.value)} /></label>
            <label><span>Wrapper command · saved only</span><textarea rows={2} value={draft.settings.launchHooks.wrapper} onChange={(event) => updateHooks("wrapper", event.target.value)} /></label>
            <label><span>Post-exit command · saved only</span><textarea rows={2} value={draft.settings.launchHooks.postExit} onChange={(event) => updateHooks("postExit", event.target.value)} /></label>
          </section> : null}

          {category === "Legacy Options" ? <section className="instance-settings-section">
            <h3>Legacy Options</h3>
            <div className="empty-state"><h4>No legacy options available.</h4><p>No supported compatibility options are currently available for this instance.</p></div>
          </section> : null}

          {error ? <p className="instance-form-error" role="alert">{error} <button type="button" onClick={() => { setError(null); setMetadataRefresh((value) => value + 1); }}>Retry</button></p> : null}
          </div>
          <footer className="instance-settings-footer">
            <Button type="button" variant="ghost" onClick={() => closeDialog()} disabled={saving}>Cancel</Button>
            <Button type="button" variant="primary" onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : "Save changes"}</Button>
          </footer>
        </main>
      </div>
    </div>,
    appShell ?? document.body,
  );
}
