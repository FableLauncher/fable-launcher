// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ArrowLeft, Box, ChevronLeft, ChevronRight, FileArchive, FileText, FolderOpen, LoaderCircle, RefreshCw, Rocket, Upload } from "lucide-react";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { InstanceIconImage } from "./InstanceIconImage";
import type { Instance, MinecraftInstallProgress } from "../../types/instance";

export type ImportMode = "modpack" | "launcher";
type LauncherKey = "official" | "curseforge" | "modrinth";
type ImportStep = "file" | "file-review" | "launchers" | "profiles" | "launcher-review";

interface ImportPreview {
  name: string;
  packVersion: string | null;
  minecraftVersion: string;
  loader: string;
  files: number;
  totalBytes: number;
  icon?: string | null;
  sourceBytes?: number;
}

interface ArchiveProgress {
  operation: string;
  completed: number;
  total: number;
  currentFile: string;
}

interface LauncherProfile {
  profileId: string;
  sourceDirectory: string;
  name: string;
  minecraftVersion: string | null;
  loader: string | null;
  loaderVersion: string | null;
  sourcePath: string | null;
  supported: boolean;
  reason: string | null;
  sharedDirectory?: boolean;
  sharedDirectoryHint: string | null;
  fileCount: number;
  totalBytes: number;
}

interface LauncherInfo {
  key: LauncherKey;
  name: string;
  title: string;
  description: string;
}

const launchers: LauncherInfo[] = [
  { key: "official", name: "Minecraft Launcher", title: "Minecraft Launcher", description: "Import instances from Minecraft Launcher" },
  { key: "curseforge", name: "CurseForge", title: "CurseForge", description: "Import instances from CurseForge" },
  { key: "modrinth", name: "Modrinth", title: "Modrinth", description: "Import instances from Modrinth" },
];

interface InstanceImportDialogProps {
  mode: ImportMode | null;
  instances: Instance[];
  onClose: () => void;
  onImported: (instance: Instance) => void;
}

function filenameFromPath(path: string) {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "Size unavailable";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)) - 1, units.length - 1);
  return `${(bytes / 1024 ** (index + 1)).toFixed(index === 0 ? 1 : 2)} ${units[index]}`;
}

function uniqueName(name: string, names: Set<string>) {
  const baseName = name.trim() || "Imported Instance";
  if (!names.has(baseName.toLocaleLowerCase())) return baseName;
  let suffix = 2;
  while (names.has(`${baseName} (${suffix})`.toLocaleLowerCase())) suffix += 1;
  return `${baseName} (${suffix})`;
}

export function InstanceImportDialog({ mode, instances, onClose, onImported }: InstanceImportDialogProps) {
  const [step, setStep] = useState<ImportStep>("file");
  const [archivePath, setArchivePath] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [name, setName] = useState("");
  const [progress, setProgress] = useState<ArchiveProgress | null>(null);
  const [installProgress, setInstallProgress] = useState<MinecraftInstallProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [launcher, setLauncher] = useState<LauncherKey | null>(null);
  const [sourceDirectory, setSourceDirectory] = useState("");
  const [profiles, setProfiles] = useState<LauncherProfile[]>([]);
  const [selectedProfiles, setSelectedProfiles] = useState<Set<string>>(new Set());
  const [targetNames, setTargetNames] = useState<Record<string, string>>({});
  const [discoveryLoading, setDiscoveryLoading] = useState(false);
  const [discoveryComplete, setDiscoveryComplete] = useState(false);
  const [launcherImportProgress, setLauncherImportProgress] = useState<{ completed: number; total: number } | null>(null);
  const operationInProgress = useRef(false);
  const discoveryRequestId = useRef(0);

  const selectedLauncher = launchers.find((item) => item.key === launcher) ?? null;
  const isManagedDefaultProfile = (profile: LauncherProfile) => launcher === "official"
    && ["latest release", "latest snapshot"].includes(profile.name.trim().toLocaleLowerCase());
  const selectedProfileList = useMemo(
    () => profiles.filter((profile) => selectedProfiles.has(profile.profileId) && profile.supported && !isManagedDefaultProfile(profile)),
    [launcher, profiles, selectedProfiles],
  );
  const sharedSourcePaths = useMemo(() => {
    const counts = new Map<string, number>();
    for (const profile of profiles) {
      if (profile.sourcePath) counts.set(profile.sourcePath, (counts.get(profile.sourcePath) ?? 0) + 1);
    }
    return new Set([...counts].filter(([, count]) => count > 1).map(([path]) => path));
  }, [profiles]);
  const isOpen = mode !== null;

  useEffect(() => {
    if (!mode) return;
    discoveryRequestId.current += 1;
    setStep(mode === "modpack" ? "file" : "launchers");
    setArchivePath(null);
    setPreview(null);
    setName("");
    setProgress(null);
    setError(null);
    setDragging(false);
    setLauncher(null);
    setSourceDirectory("");
    setProfiles([]);
    setSelectedProfiles(new Set());
    setTargetNames({});
    setDiscoveryComplete(false);
    setLauncherImportProgress(null);
  }, [mode]);

  useEffect(() => {
    if (mode !== "modpack" || step !== "file" || !isTauri()) return;
    let unlisten: (() => void) | undefined;
    let active = true;
    void getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "enter" || event.payload.type === "over") setDragging(true);
      if (event.payload.type === "leave") setDragging(false);
      if (event.payload.type === "drop") {
        setDragging(false);
        if (event.payload.paths.length !== 1) {
          setError("Drop one modpack file at a time.");
          return;
        }
        void inspectFile(event.payload.paths[0]);
      }
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch((reason: unknown) => {
      setError(typeof reason === "string" ? reason : "File drag and drop is unavailable.");
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [mode, step]);

  const inspectFile = async (path: string) => {
    if (operationInProgress.current) return;
    const extension = filenameFromPath(path).split(".").pop()?.toLowerCase();
    if (!extension || !["mrpack", "zip", "fablepack"].includes(extension)) {
      setError("Choose a .mrpack, .zip, or .fablepack file.");
      return;
    }
    if (!isTauri()) {
      setError("Modpack files are available in the Fable desktop app.");
      return;
    }
    operationInProgress.current = true;
    setBusy(true);
    setError(null);
    setArchivePath(null);
    setPreview(null);
    try {
      const command = extension === "mrpack" ? "inspect_local_modpack" : "inspect_instance_archive";
      const inspected = await invoke<ImportPreview>(command, { path });
      setArchivePath(path);
      setPreview(inspected);
      setName(inspected.name);
      setStep("file-review");
    } catch (reason) {
      setError(typeof reason === "string"
        ? reason
        : "The selected archive is malformed or uses an unsupported format.");
    } finally {
      operationInProgress.current = false;
      setBusy(false);
    }
  };

  const chooseFile = async () => {
    if (!isTauri()) {
      setError("Modpack file import is available in the Fable desktop app.");
      return;
    }
    try {
      const selected = await open({
        multiple: false,
        title: "Choose a modpack file",
        filters: [{ name: "Supported modpacks", extensions: ["mrpack", "zip", "fablepack"] }],
      });
      if (selected && !Array.isArray(selected)) await inspectFile(selected);
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to open the file picker.");
    }
  };

  const returnToFileSelection = () => {
    if (busy) return;
    setArchivePath(null);
    setPreview(null);
    setName("");
    setProgress(null);
    setInstallProgress(null);
    setError(null);
    setStep("file");
  };

  const chooseLauncher = async (key: LauncherKey) => {
    if (!isTauri()) {
      setError("Launcher import is available in the Fable desktop app.");
      return;
    }
    setLauncher(key);
    setSourceDirectory("");
    setProfiles([]);
    setSelectedProfiles(new Set());
    setStep("profiles");
    setError(null);
    setDiscoveryComplete(false);
    setDiscoveryLoading(true);
    const requestId = ++discoveryRequestId.current;
    try {
      const detected = await invoke<string | null>("detect_launcher_import_source", { launcher: key });
      if (requestId !== discoveryRequestId.current) return;
      if (!detected) {
        setSourceDirectory("");
        setProfiles([]);
        setError(`No ${launchers.find((item) => item.key === key)?.name ?? "launcher"} installation was found in its standard or configured locations. Choose its profiles or instances folder to continue.`);
        setDiscoveryComplete(true);
        return;
      }
      setSourceDirectory(detected);
      await discoverProfiles(key, detected);
    } catch (reason) {
      if (requestId === discoveryRequestId.current) {
        setError(typeof reason === "string" ? reason : `Unable to detect ${launchers.find((item) => item.key === key)?.name ?? "the launcher"}. Choose its data folder to continue.`);
        setDiscoveryComplete(true);
      }
    } finally {
      if (requestId === discoveryRequestId.current) setDiscoveryLoading(false);
    }
  };

  const discoverProfiles = async (key: LauncherKey, directory: string) => {
    const requestId = ++discoveryRequestId.current;
    setDiscoveryLoading(true);
    setDiscoveryComplete(false);
    setError(null);
    setProfiles([]);
    setSelectedProfiles(new Set());
    try {
      const found = await invoke<LauncherProfile[]>("discover_launcher_profiles", {
        launcher: key,
        sourceDirectory: directory,
      });
      if (requestId !== discoveryRequestId.current) return;
      setProfiles(found);
      setSelectedProfiles(new Set(found.filter((profile) => profile.supported && !isManagedDefaultProfile(profile)).map((profile) => profile.profileId)));
      const usedNames = new Set(instances.map((instance) => instance.name.toLocaleLowerCase()));
      const names: Record<string, string> = {};
      for (const profile of found) {
        if (!profile.supported || isManagedDefaultProfile(profile)) continue;
        const targetName = uniqueName(profile.name, usedNames);
        names[profile.profileId] = targetName;
        usedNames.add(targetName.toLocaleLowerCase());
      }
      setTargetNames(names);
    } catch (reason) {
      if (requestId === discoveryRequestId.current) {
        setError(typeof reason === "string" ? reason : "Unable to inspect launcher profiles in this folder.");
      }
    } finally {
      if (requestId === discoveryRequestId.current) {
        setDiscoveryLoading(false);
        setDiscoveryComplete(true);
      }
    }
  };

  const chooseSourceDirectory = async () => {
    if (!isTauri() || !launcher) return;
    const launcherAtStart = launcher;
    const requestId = ++discoveryRequestId.current;
    try {
      const selected = await open({ multiple: false, directory: true, title: "Choose launcher data folder" });
      if (requestId !== discoveryRequestId.current || !selected || Array.isArray(selected)) return;
      setSourceDirectory(selected);
      await discoverProfiles(launcherAtStart, selected);
    } catch (reason) {
      if (requestId === discoveryRequestId.current) {
        setError(typeof reason === "string" ? reason : "Unable to choose this launcher folder.");
      }
    }
  };

  const submitFileImport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!archivePath || !preview || !name.trim() || busy || operationInProgress.current) return;
    operationInProgress.current = true;
    setBusy(true);
    setError(null);
    setProgress(null);
    setInstallProgress(null);
    let stopListening: (() => void) | undefined;
    let stopInstallListening: (() => void) | undefined;
    try {
      stopListening = await listen<ArchiveProgress>("instance-archive-progress", (event) => {
        if (event.payload.operation === "import") setProgress(event.payload);
      });
      const extension = filenameFromPath(archivePath).split(".").pop()?.toLowerCase();
      if (extension === "mrpack") {
        stopInstallListening = await listen<MinecraftInstallProgress>("minecraft-install-progress", (event) => {
          setInstallProgress(event.payload);
        });
      }
      const command = extension === "mrpack" ? "import_local_modpack" : "import_instance";
      const instance = await invoke<Instance>(command, { path: archivePath, name: name.trim() });
      onImported(instance);
      onClose();
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to import this modpack.");
    } finally {
      stopListening?.();
      stopInstallListening?.();
      operationInProgress.current = false;
      setBusy(false);
      setProgress(null);
      setInstallProgress(null);
    }
  };

  const continueToReview = () => {
    if (!discoveryComplete || !selectedProfileList.length) return;
    setError(null);
    setStep("launcher-review");
  };

  const submitLauncherImport = async () => {
    if (!launcher || !selectedProfileList.length || busy || operationInProgress.current) return;
    const names = selectedProfileList.map((profile) => targetNames[profile.profileId]?.trim() ?? "");
    if (names.some((item) => !item || item.length > 64 || /[<>:"/\\|?*\u0000-\u001f]/.test(item) || /[. ]$/.test(item))) {
      setError("Use a valid name for every imported instance.");
      return;
    }
    const nameKeys = names.map((item) => item.toLocaleLowerCase());
    if (new Set(nameKeys).size !== nameKeys.length) {
      setError("Each imported instance needs a different name.");
      return;
    }
    const existingNames = new Set(instances.map((instance) => instance.name.toLocaleLowerCase()));
    if (nameKeys.some((item) => existingNames.has(item))) {
      setError("An instance with one of these names already exists. Choose a different name.");
      return;
    }
    operationInProgress.current = true;
    setBusy(true);
    setError(null);
    const failures: string[] = [];
    let completed = 0;
    setLauncherImportProgress({ completed, total: selectedProfileList.length });
    try {
      for (const profile of selectedProfileList) {
        const profileName = targetNames[profile.profileId]?.trim() || profile.name;
        try {
          const imported = await invoke<Instance[]>("import_launcher_profiles", {
            launcher,
            profiles: [{
              profileId: profile.profileId,
              sourceDirectory: profile.sourceDirectory,
              name: profileName,
            }],
          });
          if (!imported.length) throw new Error("The launcher did not return an imported instance.");
          imported.forEach(onImported);
          setSelectedProfiles((current) => {
            const next = new Set(current);
            next.delete(profile.profileId);
            return next;
          });
        } catch (reason) {
          failures.push(`${profile.name}: ${typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "Import failed."}`);
        }
        completed += 1;
        setLauncherImportProgress({ completed, total: selectedProfileList.length });
      }
      if (failures.length) {
        setError(`Some profiles could not be imported:\n${failures.join("\n")}`);
      } else {
        onClose();
      }
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to import the selected profiles.");
    } finally {
      operationInProgress.current = false;
      setBusy(false);
    }
  };

  const close = () => {
    if (busy) return;
    onClose();
  };

  useEffect(() => {
    if (!isOpen || busy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, isOpen, onClose]);

  const modalTitle = mode === "modpack"
    ? "Import Modpack"
    : step === "launchers"
      ? "Import from a launcher"
      : step === "launcher-review"
        ? "Review launcher import"
        : `Import from ${selectedLauncher?.title ?? "a launcher"}`;

  return (
    <Modal
      isOpen={isOpen}
      title={modalTitle}
      onClose={close}
      className="library-import-modal"
    >
      {mode === "modpack" && step === "file" ? <div className="library-import-content">
          <p className="library-import-subtitle">Install a modpack from a local file</p>
          <div className={`library-import-dropzone${dragging ? " is-dragging" : ""}`}>
            <span className="library-import-dropzone-icon"><FileArchive size={28} aria-hidden="true" /></span>
            <h4>{busy ? "Checking modpack…" : "Drop a modpack file here, or browse"}</h4>
            <p>Modrinth (.mrpack), ZIP (.zip), Fable Pack (.fablepack)</p>
            {busy ? <LoaderCircle size={18} className="instance-spin" aria-label="Checking archive" /> : <Button type="button" icon={<FileText size={15} />} onClick={() => void chooseFile()}>Choose file</Button>}
          </div>
          {error ? <p className="instance-form-error" role="alert">{error}</p> : null}
          <div className="modal-actions"><Button type="button" variant="ghost" onClick={close} disabled={busy}>Cancel</Button></div>
      </div> : null}
      {mode === "modpack" && step === "file-review" ? <form className="library-import-content" onSubmit={(event) => void submitFileImport(event)}>
          <button type="button" className="library-import-back" onClick={returnToFileSelection} disabled={busy}><ArrowLeft size={15} />Choose another file</button>
          <p className="library-import-subtitle">Review the pack details before adding it to your library.</p>
          {preview ? <>
            <div className="library-import-file-summary">
              {preview.icon ? <InstanceIconImage icon={preview.icon} fallback={<FileArchive size={18} />} /> : <FileArchive size={18} />}
              <span><strong>{filenameFromPath(archivePath ?? "")}</strong><small>{preview.sourceBytes === undefined ? "File size unavailable" : formatBytes(preview.sourceBytes)} · {preview.files} files</small></span>
            </div>
            <div className="library-import-pack-summary">
              <strong>{preview.name}</strong>
              <span>{preview.packVersion ? `Pack ${preview.packVersion} · ` : ""}Minecraft {preview.minecraftVersion} · {preview.loader} · {formatBytes(preview.totalBytes)} unpacked</span>
            </div>
            <label className="library-import-name-field"><span>Instance name</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required disabled={busy} /></label>
            <p className="instance-settings-warning">Only import packs you trust. Included mods and other game files may run when Minecraft starts.</p>
          </> : null}
          {progress ? <div className="instance-export-progress"><p>{progress.currentFile}</p><progress max={progress.total || 1} value={progress.completed} /><small>{progress.total ? `${Math.round(progress.completed / progress.total * 100)}%` : "Preparing…"}</small></div> : null}
          {installProgress ? <div className="instance-export-progress"><p>{installProgress.phase}{installProgress.currentFile ? ` · ${installProgress.currentFile}` : ""}</p><progress max={100} value={installProgress.percentage} /><small>{Math.round(installProgress.percentage)}%</small></div> : null}
          {error ? <p className="instance-form-error" role="alert">{error}</p> : null}
          <div className="modal-actions"><Button type="button" variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button type="submit" icon={<Upload size={15} />} disabled={busy || !name.trim()}>{busy ? "Importing…" : "Import Modpack"}</Button></div>
      </form> : null}

      {mode === "launcher" ? <div className="library-import-content" aria-busy={discoveryLoading || busy}>
        {step === "launchers" ? <>
          <p className="library-import-subtitle">Choose where your instances are</p>
          <div className="library-import-launcher-list">
            {launchers.map(({ key, name: launcherName, description }) => <button key={key} type="button" className="library-import-launcher-option" onClick={() => void chooseLauncher(key)} disabled={busy}>
              <span className="library-import-launcher-icon" aria-hidden="true"><FolderOpen size={22} /></span>
              <span className="library-import-launcher-copy"><strong>{launcherName}</strong><small>{description}</small></span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>)}
          </div>
        </> : null}
        {step === "profiles" && selectedLauncher ? <>
          <div className="library-import-subpage-heading">
            <button type="button" className="library-import-back" onClick={() => { setStep("launchers"); setError(null); }} disabled={busy || discoveryLoading}><ChevronLeft size={16} />Back</button>
            <div><strong>Import from {selectedLauncher.title}</strong><small>Choose profiles to bring into Fable Launcher.</small></div>
          </div>
          <div className="library-import-source-row">
            <FolderOpen size={17} aria-hidden="true" />
            <code title={sourceDirectory || "Choose a launcher folder"}>{sourceDirectory || "Choose a launcher folder"}</code>
            <Button type="button" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => sourceDirectory && launcher ? void discoverProfiles(launcher, sourceDirectory) : undefined} disabled={!sourceDirectory || discoveryLoading}>Refresh</Button>
            <Button type="button" variant="secondary" onClick={() => void chooseSourceDirectory()} disabled={discoveryLoading}>Choose folder...</Button>
          </div>
          <div className="library-import-profiles-heading">
            <strong>PROFILES ({profiles.length})</strong>
            <button type="button" onClick={() => setSelectedProfiles(new Set())} disabled={!selectedProfiles.size || discoveryLoading}>Clear</button>
          </div>
          {discoveryLoading ? <div className="library-import-state" role="status" aria-live="polite"><RefreshCw size={17} className="instance-spin" />Scanning launcher profiles…</div> : null}
          {!discoveryLoading && discoveryComplete && profiles.length === 0 ? <div className="library-import-state library-import-empty-state" role={error ? "alert" : "status"}><strong>{error ? "Could not load profiles" : "No profiles found"}</strong><span>{error ?? "No Minecraft profiles were found in this folder. Choose another folder to try again."}</span></div> : null}
          {!discoveryLoading && profiles.length > 0 && !profiles.some((profile) => profile.supported && !isManagedDefaultProfile(profile)) ? <div className="library-import-state library-import-empty-state" role="status"><strong>No importable profiles</strong><span>The discovered profiles are unsupported or managed by Minecraft Launcher.</span></div> : null}
          {!discoveryLoading && profiles.length ? <div className="library-import-profile-list">
            {profiles.map((profile) => {
              const defaultProfile = isManagedDefaultProfile(profile);
              return <label key={profile.profileId} className={`library-import-profile-row${profile.supported && !defaultProfile ? "" : " is-disabled"}`}>
              <input
                type="checkbox"
                checked={selectedProfiles.has(profile.profileId)}
                disabled={!profile.supported || defaultProfile || busy}
                onChange={(event) => setSelectedProfiles((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(profile.profileId);
                  else next.delete(profile.profileId);
                  return next;
                })}
              />
              <span className="library-import-profile-icon"><Box size={18} /></span>
              <span className="library-import-profile-info">
                <strong>{profile.name.trim() || "Unnamed profile"}</strong>
                <small>{profile.minecraftVersion ?? "Unknown version"} · {profile.loader ?? "Unknown loader"} · {selectedLauncher?.name ?? "Launcher"}</small>
                {profile.reason || defaultProfile || profile.sourcePath && sharedSourcePaths.has(profile.sourcePath) ? <span className="library-import-profile-warnings">
                  {profile.reason || defaultProfile ? <small className="library-import-profile-warning">{profile.reason ?? "Use Fable's existing Latest Release or Latest Snapshot instance."}</small> : null}
                  {profile.sourcePath && sharedSourcePaths.has(profile.sourcePath) ? <small className="library-import-profile-warning">Shares a game directory with another profile; this import will copy its files.</small> : null}
                </span> : null}
              </span>
            </label>;
            })}
          </div> : null}
        </> : null}
        {step === "launcher-review" ? <>
          <div className="library-import-subpage-heading">
            <button type="button" className="library-import-back" onClick={() => { setStep("profiles"); setError(null); }} disabled={busy}><ChevronLeft size={16} />Back</button>
            <div><strong>Review selected profiles</strong><small>Source files are copied; the original launcher is left unchanged.</small></div>
          </div>
          <div className="library-import-review-list">
            {selectedProfileList.map((profile) => <article className="library-import-review-card" key={profile.profileId}>
              <strong>{profile.name}</strong>
              <small className="library-import-review-meta">{profile.minecraftVersion ?? "Unknown version"} · {profile.loader ?? "Unknown loader"} · {selectedLauncher?.name}</small>
              <small className="library-import-review-meta" title={profile.sourcePath ?? profile.sourceDirectory}>Source: {profile.sourcePath ?? profile.sourceDirectory}</small>
              <small className="library-import-review-meta">{profile.fileCount} supported files · {formatBytes(profile.totalBytes)}{profile.sharedDirectoryHint ? ` · ${profile.sharedDirectoryHint}` : ""}</small>
              <label><span>Fable instance name</span><input value={targetNames[profile.profileId] ?? profile.name} maxLength={64} disabled={busy} onChange={(event) => setTargetNames((current) => ({ ...current, [profile.profileId]: event.target.value }))} /></label>
            </article>)}
          </div>
          {launcherImportProgress ? <div className="library-import-progress">
            <progress max={launcherImportProgress.total || 1} value={launcherImportProgress.completed} />
            <small>Processed {launcherImportProgress.completed} of {launcherImportProgress.total} profiles</small>
          </div> : null}
        </> : null}
        {error && !(step === "profiles" && discoveryComplete && profiles.length === 0) ? <p className="instance-form-error" role="alert">{error}</p> : null}
        {step === "profiles" ? <div className="library-import-footer">
          <span className="library-import-footer-count">{selectedProfileList.length} selected</span>
          <div className="modal-actions"><Button type="button" variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button type="button" icon={<ChevronRight size={15} />} onClick={continueToReview} disabled={!discoveryComplete || discoveryLoading || selectedProfileList.length === 0}>Continue</Button></div>
        </div> : null}
        {step === "launcher-review" ? <div className="modal-actions"><Button type="button" variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button type="button" icon={<Rocket size={15} />} onClick={() => void submitLauncherImport()} disabled={busy || selectedProfileList.length === 0}>{busy ? "Importing…" : "Import selected"}</Button></div> : null}
      </div> : null}
    </Modal>
  );
}
