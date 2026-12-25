// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ArrowLeft, ChevronLeft, ChevronRight, FileArchive, FileText, FolderOpen, LoaderCircle, RefreshCw, Rocket, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { claimEscapeKeydown } from "../ui/escape";
import { InstanceIconImage } from "./InstanceIconImage";
import { translateStructuredError, type StructuredError } from "../../i18n";
import {
  getLauncherImportAction,
  getLauncherImportDiagnostic,
  type LauncherImportSource,
  type LauncherProfile,
} from "../../features/instances/importFlow";
import type { Instance, MinecraftInstallProgress } from "../../types/instance";
import { LauncherImportResults, type LauncherImportFailure } from "./LauncherImportResults";
import { LauncherProfileRow } from "./LauncherProfileRow";

export type ImportMode = "modpack" | "launcher";
type LauncherKey = LauncherImportSource;
type ImportStep = "file" | "file-review" | "launchers" | "profiles" | "launcher-review" | "launcher-results";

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

interface LauncherInfo {
  key: LauncherKey;
  name: string;
  title: string;
}

const launchers: LauncherInfo[] = [
  { key: "official", name: "Minecraft Launcher", title: "Minecraft Launcher" },
  { key: "curseforge", name: "CurseForge", title: "CurseForge" },
  { key: "modrinth", name: "Modrinth", title: "Modrinth" },
];

interface InstanceImportDialogProps {
  mode: ImportMode | null;
  initialLauncher?: LauncherImportSource | null;
  instances: Instance[];
  onClose: () => void;
  onBackToSources?: () => void;
  onImported: (instance: Instance) => void;
  onOpenImported: (instanceId: string) => void;
}

function filenameFromPath(path: string) {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function formatBytes(bytes: number, locale: string, unavailable: string) {
  if (!Number.isFinite(bytes) || bytes < 0) return unavailable;
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)) - 1, units.length - 1);
  const value = new Intl.NumberFormat(locale, {
    maximumFractionDigits: index === 0 ? 1 : 2,
  }).format(bytes / 1024 ** (index + 1));
  return `${value} ${units[index]}`;
}

function uniqueName(name: string, names: Set<string>, fallbackName: string) {
  const baseName = name.trim() || fallbackName;
  if (!names.has(baseName.toLocaleLowerCase())) return baseName;
  let suffix = 2;
  while (names.has(`${baseName} (${suffix})`.toLocaleLowerCase())) suffix += 1;
  return `${baseName} (${suffix})`;
}

function getStructuredError(value: unknown): StructuredError | null {
  if (!value || typeof value !== "object" || !("code" in value) || typeof value.code !== "string") return null;
  if (!("params" in value) || value.params === undefined) return { code: value.code };
  if (!value.params || typeof value.params !== "object" || Array.isArray(value.params)) return null;
  const params: Record<string, string | number> = {};
  for (const [key, param] of Object.entries(value.params)) {
    if (typeof param !== "string" && typeof param !== "number") return null;
    params[key] = param;
  }
  return { code: value.code, params };
}

export function InstanceImportDialog({ mode, initialLauncher = null, instances, onClose, onBackToSources, onImported, onOpenImported }: InstanceImportDialogProps) {
  const { t, i18n } = useTranslation("instances");
  const [step, setStep] = useState<ImportStep>(() => mode === "modpack" ? "file" : initialLauncher ? "profiles" : "launchers");
  const [archivePath, setArchivePath] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [name, setName] = useState("");
  const [progress, setProgress] = useState<ArchiveProgress | null>(null);
  const [installProgress, setInstallProgress] = useState<MinecraftInstallProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [launcher, setLauncher] = useState<LauncherKey | null>(initialLauncher);
  const [sourceDirectory, setSourceDirectory] = useState("");
  const [profiles, setProfiles] = useState<LauncherProfile[]>([]);
  const [selectedProfiles, setSelectedProfiles] = useState<Set<string>>(new Set());
  const [targetNames, setTargetNames] = useState<Record<string, string>>({});
  const [discoveryLoading, setDiscoveryLoading] = useState(Boolean(initialLauncher));
  const [discoveryComplete, setDiscoveryComplete] = useState(false);
  const [launcherImportProgress, setLauncherImportProgress] = useState<{ completed: number; total: number } | null>(null);
  const [launcherImportResults, setLauncherImportResults] = useState<{ instances: Instance[]; failures: LauncherImportFailure[] } | null>(null);
  const operationInProgress = useRef(false);
  const discoveryRequestId = useRef(0);

  const translateImport = (key: string, params?: Record<string, string | number>) =>
    params ? i18n.t(key, { ns: "instances", ...params }) : i18n.t(key, { ns: "instances" });
  const localizeFailure = (reason: unknown, fallbackKey: string, params?: Record<string, string | number>) => {
    const fallback = translateImport(fallbackKey, params);
    const structured = getStructuredError(reason);
    if (structured) {
      const diagnostic = getLauncherImportDiagnostic(reason);
      if (diagnostic) console.warn("Launcher profile discovery diagnostic", diagnostic);
      return translateStructuredError(structured, fallback);
    }
    console.error("Instance import operation failed", reason);
    return fallback;
  };
  const localizedFormatBytes = (bytes: number) => formatBytes(
    bytes,
    i18n.resolvedLanguage ?? "en",
    t("import.file.sizeUnavailable"),
  );

  const selectedLauncher = launchers.find((item) => item.key === launcher) ?? null;
  const launcherImportAction = launcher ? getLauncherImportAction(launcher) : null;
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
    setStep(mode === "modpack" ? "file" : initialLauncher ? "profiles" : "launchers");
    setArchivePath(null);
    setPreview(null);
    setName("");
    setProgress(null);
    setError(null);
    setDragging(false);
    setLauncher(initialLauncher);
    setSourceDirectory("");
    setProfiles([]);
    setSelectedProfiles(new Set());
    setTargetNames({});
    setDiscoveryComplete(false);
    setDiscoveryLoading(false);
    setLauncherImportProgress(null);
    setLauncherImportResults(null);
    if (mode === "launcher" && initialLauncher) void chooseLauncher(initialLauncher);
  }, [initialLauncher, mode]);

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
        setError(translateImport("import.errors.dropOneFile"));
          return;
        }
        void inspectFile(event.payload.paths[0]);
      }
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch((reason: unknown) => {
      setError(localizeFailure(reason, "import.errors.dragDropUnavailable"));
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
      setError(translateImport("import.errors.unsupportedFile"));
      return;
    }
    if (!isTauri()) {
      setError(translateImport("import.errors.fileDesktopOnly"));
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
      setError(localizeFailure(reason, "import.errors.malformedArchive"));
    } finally {
      operationInProgress.current = false;
      setBusy(false);
    }
  };

  const chooseFile = async () => {
    if (!isTauri()) {
      setError(translateImport("import.errors.importDesktopOnly"));
      return;
    }
    try {
      const selected = await open({
        multiple: false,
        title: t("import.file.chooseTitle"),
        filters: [{ name: t("import.file.supportedModpacks"), extensions: ["mrpack", "zip", "fablepack"] }],
      });
      if (selected && !Array.isArray(selected)) await inspectFile(selected);
    } catch (reason) {
      setError(localizeFailure(reason, "import.errors.openFilePicker"));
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
      setError(translateImport("import.errors.launcherDesktopOnly"));
      return;
    }
    setLauncher(key);
    setSourceDirectory("");
    setProfiles([]);
    setSelectedProfiles(new Set());
    setLauncherImportResults(null);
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
        const launcherName = launchers.find((item) => item.key === key)?.name ?? translateImport("import.title.fromLauncherFallback");
        setError(translateImport("import.errors.noLauncherInstallation", { launcherName }));
        setDiscoveryComplete(true);
        return;
      }
      setSourceDirectory(detected);
      await discoverProfiles(key, detected);
    } catch (reason) {
      if (requestId === discoveryRequestId.current) {
        const launcherName = launchers.find((item) => item.key === key)?.name ?? translateImport("import.title.fromLauncherFallback");
        setError(localizeFailure(reason, "import.errors.detectLauncher", { launcherName }));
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
      for (const profile of found) {
        if (profile.reason) console.warn("Launcher profile could not be imported", { profileId: profile.profileId, reason: profile.reason });
      }
      setSelectedProfiles(new Set(found.filter((profile) => profile.supported && !isManagedDefaultProfile(profile)).map((profile) => profile.profileId)));
      const usedNames = new Set(instances.map((instance) => instance.name.toLocaleLowerCase()));
      const names: Record<string, string> = {};
      for (const profile of found) {
        if (!profile.supported || isManagedDefaultProfile(profile)) continue;
        const targetName = uniqueName(profile.name, usedNames, translateImport("import.defaultInstanceName"));
        names[profile.profileId] = targetName;
        usedNames.add(targetName.toLocaleLowerCase());
      }
      setTargetNames(names);
    } catch (reason) {
      if (requestId === discoveryRequestId.current) {
        setError(localizeFailure(reason, "import.errors.inspectProfiles"));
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
      const selected = await open({ multiple: false, directory: true, title: t("import.profiles.chooseLauncherFolder") });
      if (requestId !== discoveryRequestId.current || !selected || Array.isArray(selected)) return;
      setSourceDirectory(selected);
      await discoverProfiles(launcherAtStart, selected);
    } catch (reason) {
      if (requestId === discoveryRequestId.current) {
        setError(localizeFailure(reason, "import.errors.chooseLauncherFolder"));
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
      setError(localizeFailure(reason, "import.errors.importModpack"));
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
      setError(translateImport("import.errors.invalidInstanceName"));
      return;
    }
    const nameKeys = names.map((item) => item.toLocaleLowerCase());
    if (new Set(nameKeys).size !== nameKeys.length) {
      setError(translateImport("import.errors.duplicateInstanceNames"));
      return;
    }
    const existingNames = new Set(instances.map((instance) => instance.name.toLocaleLowerCase()));
    if (nameKeys.some((item) => existingNames.has(item))) {
      setError(translateImport("import.errors.existingInstanceName"));
      return;
    }
    operationInProgress.current = true;
    setBusy(true);
    setError(null);
    const successes: Instance[] = [];
    const failures: LauncherImportFailure[] = [];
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
          imported.forEach((instance) => {
            successes.push(instance);
            onImported(instance);
          });
          setSelectedProfiles((current) => {
            const next = new Set(current);
            next.delete(profile.profileId);
            return next;
          });
        } catch (reason) {
          const message = localizeFailure(reason, "import.errors.importProfiles");
          failures.push({ profileId: profile.profileId, profileName: profile.name, message });
        }
        completed += 1;
        setLauncherImportProgress({ completed, total: selectedProfileList.length });
      }
      setLauncherImportResults({ instances: successes, failures });
      setStep("launcher-results");
    } catch (reason) {
      setError(localizeFailure(reason, "import.errors.importProfiles"));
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
        if (!claimEscapeKeydown(event)) return;
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, isOpen, onClose]);

  const modalTitle = mode === "modpack"
    ? t("import.title.modpack")
    : step === "launchers"
      ? t("import.title.launchers")
      : step === "launcher-review"
        ? t("import.title.launcherReview")
        : step === "launcher-results"
          ? t("import.results.title")
          : selectedLauncher
            ? t("import.title.fromLauncher", { launcherName: selectedLauncher.title })
            : t("import.title.fromLauncherFallback");

  return (
    <Modal
      isOpen={isOpen}
      title={modalTitle}
      onClose={close}
      className={`library-import-modal${mode === "launcher" && step === "profiles" ? " library-import-modal-profiles" : ""}`}
    >
      {mode === "modpack" && step === "file" ? <div key={step} className="library-import-content library-import-step-panel">
          <p className="library-import-subtitle">{t("import.file.subtitle")}</p>
          <div className={`library-import-dropzone${dragging ? " is-dragging" : ""}`}>
            <span className="library-import-dropzone-icon"><FileArchive size={28} aria-hidden="true" /></span>
            <h4>{busy ? t("import.file.checkingModpack") : t("import.file.dropPrompt")}</h4>
            <p>{t("import.file.formats")}</p>
            {busy ? <LoaderCircle size={18} className="instance-spin" aria-label={t("import.file.checkingArchive")} /> : <Button type="button" icon={<FileText size={15} />} onClick={() => void chooseFile()}>{t("import.actions.chooseFile")}</Button>}
          </div>
          {error ? <p className="instance-form-error" role="alert">{error}</p> : null}
          <div className="modal-actions"><Button type="button" variant="ghost" onClick={close} disabled={busy}>{t("import.actions.cancel")}</Button></div>
      </div> : null}
      {mode === "modpack" && step === "file-review" ? <form key={step} className="library-import-content library-import-step-panel" onSubmit={(event) => void submitFileImport(event)}>
          <button type="button" className="library-import-back" onClick={returnToFileSelection} disabled={busy}><ArrowLeft size={15} />{t("import.file.chooseAnother")}</button>
          <p className="library-import-subtitle">{t("import.file.reviewSubtitle")}</p>
          <div className="library-import-step-scroll">
            {preview ? <>
              <div className="library-import-file-summary">
                {preview.icon ? <InstanceIconImage icon={preview.icon} fallback={<FileArchive size={18} />} /> : <FileArchive size={18} />}
                <span><strong>{filenameFromPath(archivePath ?? "")}</strong><small>{preview.sourceBytes === undefined ? t("import.file.sizeUnavailable") : localizedFormatBytes(preview.sourceBytes)} · {t("import.file.fileCount", { count: preview.files })}</small></span>
              </div>
              <div className="library-import-pack-summary">
                <strong>{preview.name}</strong>
                <span>{preview.packVersion ? <>{t("import.file.packVersion", { version: preview.packVersion })} · </> : null}{t("import.file.minecraftVersion", { version: preview.minecraftVersion })} · {preview.loader} · {t("import.file.unpacked", { size: localizedFormatBytes(preview.totalBytes) })}</span>
              </div>
              <label className="library-import-name-field"><span>{t("import.file.instanceName")}</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required disabled={busy} /></label>
              <p className="instance-settings-warning">{t("import.file.trustWarning")}</p>
            </> : null}
            {progress ? <div className="instance-export-progress"><p>{progress.currentFile}</p><progress max={progress.total || 1} value={progress.completed} /><small>{progress.total ? t("import.file.progressPercent", { percent: Math.round(progress.completed / progress.total * 100) }) : t("import.file.preparing")}</small></div> : null}
            {installProgress ? <div className="instance-export-progress"><p>{t("import.file.installing")}{installProgress.currentFile ? ` · ${installProgress.currentFile}` : ""}</p><progress max={100} value={installProgress.percentage} /><small>{t("import.file.progressPercent", { percent: Math.round(installProgress.percentage) })}</small></div> : null}
            {error ? <p className="instance-form-error" role="alert">{error}</p> : null}
          </div>
          <div className="modal-actions"><Button type="button" variant="ghost" onClick={close} disabled={busy}>{t("import.actions.cancel")}</Button><Button type="submit" icon={<Upload size={15} />} disabled={busy || !name.trim()}>{busy ? t("import.actions.importing") : t("import.actions.importModpack")}</Button></div>
      </form> : null}

      {mode === "launcher" ? <div className="library-import-content" aria-busy={discoveryLoading || busy}>
        {step === "launchers" ? <div key={step} className="library-import-step-panel">
          <p className="library-import-subtitle">{t("import.launchers.subtitle")}</p>
          <div className="library-import-launcher-list">
            {launchers.map(({ key, name: launcherName }) => <button key={key} type="button" className="library-import-launcher-option" onClick={() => void chooseLauncher(key)} disabled={busy}>
              <span className="library-import-launcher-icon" aria-hidden="true"><FolderOpen size={22} /></span>
              <span className="library-import-launcher-copy"><strong>{launcherName}</strong><small>{t("import.launchers.description", { launcherName })}</small></span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>)}
          </div>
        </div> : null}
        {step === "profiles" && selectedLauncher ? <div key={step} className="library-import-step-panel">
          <div className="library-import-subpage-heading">
            <button type="button" className="library-import-back" onClick={() => {
              if (onBackToSources) onBackToSources();
              else { setStep("launchers"); setError(null); }
            }} disabled={busy || discoveryLoading}><ChevronLeft size={16} />{t("import.profiles.back")}</button>
            <div><strong>{t("import.title.fromLauncher", { launcherName: selectedLauncher.title })}</strong><small>{t("import.launchers.chooseProfiles")}</small></div>
          </div>
          <div className="library-import-source-row">
            <FolderOpen size={17} aria-hidden="true" />
            <code title={sourceDirectory || t("import.profiles.sourceFolder")}>{sourceDirectory || t("import.profiles.sourceFolder")}</code>
            <Button type="button" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => sourceDirectory && launcher ? void discoverProfiles(launcher, sourceDirectory) : undefined} disabled={!sourceDirectory || discoveryLoading}>{t("import.profiles.refresh")}</Button>
            <Button type="button" variant="secondary" onClick={() => void chooseSourceDirectory()} disabled={discoveryLoading}>{t("import.profiles.chooseFolder")}</Button>
          </div>
          <div className="library-import-profiles-heading">
            <strong>{t("import.launchers.profilesHeading", { count: profiles.length })}</strong>
            <button type="button" onClick={() => setSelectedProfiles(new Set())} disabled={!selectedProfiles.size || discoveryLoading}>{t("import.profiles.clear")}</button>
          </div>
          {discoveryLoading ? <div className="library-import-state" role="status" aria-live="polite"><RefreshCw size={17} className="instance-spin" />{t("import.profiles.scanning")}</div> : null}
          {!discoveryLoading && discoveryComplete && profiles.length === 0 ? <div className="library-import-state library-import-empty-state" role={error ? "alert" : "status"}><strong>{error ? t("import.profiles.couldNotLoad") : t("import.profiles.noneFound")}</strong><span>{error ?? t("import.profiles.emptyHelp")}</span></div> : null}
          {!discoveryLoading && profiles.length > 0 && !profiles.some((profile) => profile.supported && !isManagedDefaultProfile(profile)) ? <div className="library-import-state library-import-empty-state" role="status"><strong>{t("import.profiles.noneImportable")}</strong><span>{t("import.profiles.unsupportedHelp")}</span></div> : null}
          {!discoveryLoading && profiles.length ? <div className="library-import-profile-list">
            {profiles.map((profile) => {
              const defaultProfile = isManagedDefaultProfile(profile);
              const disabled = !profile.supported || defaultProfile || busy;
              return <LauncherProfileRow
                key={profile.profileId}
                profile={profile}
                selected={selectedProfiles.has(profile.profileId)}
                disabled={disabled}
                disabledReason={defaultProfile ? t("import.profiles.managedDefault") : !profile.supported ? t("import.profiles.notImportable") : null}
                destinationName={launcher !== "official" ? targetNames[profile.profileId] ?? null : null}
                sharedDirectory={profile.sharedDirectory || Boolean(profile.sourcePath && sharedSourcePaths.has(profile.sourcePath))}
                onSelectionChange={(profileId, selected) => setSelectedProfiles((current) => {
                  const next = new Set(current);
                  if (selected) next.add(profileId);
                  else next.delete(profileId);
                  return next;
                })}
              />;
            })}
          </div> : null}
          {!discoveryLoading && profiles.length > 0 ? <p className="library-import-capabilities">{t("import.profiles.capabilitiesNotice")}</p> : null}
          {launcherImportProgress && step === "profiles" ? <div className="library-import-progress">
            <progress max={launcherImportProgress.total || 1} value={launcherImportProgress.completed} />
            <small>{t("import.profiles.processedProgress", { completed: launcherImportProgress.completed, total: launcherImportProgress.total })}</small>
          </div> : null}
        </div> : null}
        {step === "launcher-review" ? <div key={step} className="library-import-step-panel">
          <div className="library-import-subpage-heading">
            <button type="button" className="library-import-back" onClick={() => { setStep("profiles"); setError(null); }} disabled={busy}><ChevronLeft size={16} />{t("import.profiles.back")}</button>
            <div><strong>{t("import.profiles.reviewTitle")}</strong><small>{t("import.profiles.reviewSubtitle")}</small></div>
          </div>
          <div className="library-import-review-list">
            {selectedProfileList.map((profile) => <article className="library-import-review-card" key={profile.profileId}>
              <strong>{profile.name}</strong>
              <small className="library-import-review-meta">{profile.minecraftVersion ?? t("import.profiles.unknownVersion")} · {profile.loader ?? t("import.profiles.unknownLoader")} · {selectedLauncher?.name}</small>
              <small className="library-import-review-meta" title={profile.sourcePath ?? profile.sourceDirectory}>{t("import.profiles.sourceLabel", { path: profile.sourcePath ?? profile.sourceDirectory })}</small>
              <small className="library-import-review-meta">{t("import.profiles.supportedFiles", { count: profile.fileCount })} · {localizedFormatBytes(profile.totalBytes)}{profile.sharedDirectoryHint ? ` · ${t("import.profiles.sharedDirectory")}` : ""}</small>
              <label><span>{t("import.profiles.fableInstanceName")}</span><input value={targetNames[profile.profileId] ?? profile.name} maxLength={64} disabled={busy} onChange={(event) => setTargetNames((current) => ({ ...current, [profile.profileId]: event.target.value }))} /></label>
            </article>)}
          </div>
          {launcherImportProgress ? <div className="library-import-progress">
            <progress max={launcherImportProgress.total || 1} value={launcherImportProgress.completed} />
            <small>{t("import.profiles.processedProgress", { completed: launcherImportProgress.completed, total: launcherImportProgress.total })}</small>
          </div> : null}
        </div> : null}
        {error && !(step === "profiles" && discoveryComplete && profiles.length === 0) ? <p className="instance-form-error" role="alert">{error}</p> : null}
        {step === "profiles" ? <div className="library-import-footer">
          <span className="library-import-footer-count">{t("import.profiles.selected", { count: selectedProfileList.length })}</span>
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={close} disabled={busy}>{t("import.actions.cancel")}</Button>
            <Button
              type="button"
              icon={launcherImportAction === "continue" ? <ChevronRight size={15} /> : <Rocket size={15} />}
              onClick={() => {
                if (!launcherImportAction) return;
                if (launcherImportAction === "continue") continueToReview();
                else void submitLauncherImport();
              }}
              disabled={!launcherImportAction || !discoveryComplete || discoveryLoading || selectedProfileList.length === 0 || busy}
            >
              {busy ? t("import.actions.importing") : launcherImportAction === "continue" ? t("import.actions.continue") : t("import.actions.importSelected")}
            </Button>
          </div>
        </div> : null}
        {step === "launcher-review" ? <div className="modal-actions"><Button type="button" variant="ghost" onClick={close} disabled={busy}>{t("import.actions.cancel")}</Button><Button type="button" icon={<Rocket size={15} />} onClick={() => void submitLauncherImport()} disabled={busy || selectedProfileList.length === 0}>{busy ? t("import.actions.importing") : t("import.actions.importSelected")}</Button></div> : null}
        {step === "launcher-results" && launcherImportResults ? <div key={step} className="library-import-step-panel"><LauncherImportResults
          instances={launcherImportResults.instances}
          failures={launcherImportResults.failures}
          warnings={[]}
          onOpenInstance={onOpenImported}
          onBackToProfiles={() => {
            setStep("profiles");
            setLauncherImportResults(null);
            setLauncherImportProgress(null);
            setError(null);
          }}
          onReturnToInstances={onClose}
        /></div> : null}
      </div> : null}
    </Modal>
  );
}
