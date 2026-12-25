// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { save } from "@tauri-apps/plugin-dialog";
import { ArrowLeft, Box, ChevronDown, ChevronRight, Clock3, Copy, Download, FileText, Files, Folder, FolderOpen, Globe2, ImagePlus, Pencil, Play, Plus, RefreshCw, ScrollText, Search, Settings, Share2, Square, Tag, Terminal, Trash2, Upload } from "lucide-react";
import { Button } from "../components/ui/Button";
import { PageContainer } from "../components/layout/PageContainer";
import type { InstanceAction } from "../components/instances/InstanceActionMenu";
import { InstanceIconImage } from "../components/instances/InstanceIconImage";
import { InstanceContentView, type InstanceContentCategory, type InstanceContentRow } from "../components/instances/InstanceContentView";
import { Modal } from "../components/ui/Modal";
import { getInstanceIconUrl } from "../features/instanceIcons";
import { buildExportTree, estimateExportSize, formatExportSize, getExportSelectionStats, isValidPackVersion, safePackFileName, setExportNodeSelection, validateExportPackName, type ExportFileEntry, type ExportSelectionStats, type ExportTreeNode } from "../features/instanceExport";
import { useMotionPresence } from "../features/motion/useMotionPresence";
import { useTranslation } from "react-i18next";
import { loaderLabels, type BrowseCategory, type CompatibleContentVersion, type ContentInstallResult, type ContentUpdateCheck, type Instance, type InstanceFileEntry, type InstalledContent, type MinecraftLaunchState } from "../types/instance";

type DetailSection = "Content" | "Files" | "Worlds" | "Logs" | "Share";
type FileContentCategory = InstanceContentCategory;
interface ListedContentFile { entry: InstanceFileEntry; category: FileContentCategory }
interface ArchiveProgress { instanceId: string; operation: string; completed: number; total: number; currentFile: string }
interface ExportTreeRowProps {
  node: ExportTreeNode;
  depth: number;
  selectionStats: Map<string, ExportSelectionStats>;
  expandedPaths: ReadonlySet<string>;
  onToggleSelected: (node: ExportTreeNode, selected: boolean) => void;
  onToggleExpanded: (path: string) => void;
}
const contentTypeByCategory: Record<FileContentCategory, string> = {
  Mods: "mod",
  "Resource Packs": "resourcepack",
  Shaders: "shader",
  "Data Packs": "datapack",
};
const contentDirectories: Record<Exclude<FileContentCategory, "Data Packs">, string> = {
  Mods: "mods",
  "Resource Packs": "resourcepacks",
  Shaders: "shaderpacks",
};

interface InstanceDetailProps {
  instance: Instance;
  initialSection?: DetailSection;
  initialSessionState?: InstanceDetailSessionState;
  onSessionStateChange?: (state: InstanceDetailSessionState) => void;
  launchState: MinecraftLaunchState;
  gameStateReady: boolean;
  onOpenSettings: () => void;
  onBack: () => void;
  onLaunch: () => void;
  onOpenConsole: () => void;
  onStop: () => void;
  onRename: () => void;
  onDuplicate: (name: string, icon: string | null, copyContent: boolean, copyWorlds: boolean) => Promise<Instance>;
  onRepair: () => void;
  onDelete: () => void;
  onRemoveContent: (instanceId: string, contentId: string) => Promise<void>;
  onSyncContentIcons: (instanceId: string) => Promise<void>;
  onSetContentEnabled: (instanceId: string, contentId: string, enabled: boolean) => Promise<void>;
  onUploadMods: (filePaths: string[]) => Promise<Instance>;
  onCheckContentUpdates: (instanceId: string, notifyAvailable?: boolean) => Promise<ContentUpdateCheck[]>;
  onEnsureFabricApi: (instanceId: string) => Promise<ContentInstallResult>;
  onUpdateContent: (instanceId: string, contentId: string, versionId?: string) => Promise<ContentInstallResult>;
  onContentUpdated: (instanceId: string, name: string, contentId: string, version: string) => void;
  onContentUpdateFailed: (instanceId: string, name: string, contentId: string) => void;
  onUpdatesCompleted: (instanceId: string, updated: number, failed: number) => void;
  logs: string[];
  onRefreshLogs: () => Promise<void>;
  onBrowseContent: (category: BrowseCategory) => void;
  onShowToast: (message: string) => void;
}

export interface InstanceDetailSessionState {
  instanceId: string;
  section: DetailSection;
  contentCategory: InstanceContentCategory;
  relativePath: string;
  fileSearch: string;
  canHibernate: boolean;
}

function formatSize(size: number | null) {
  if (size === null) return "—";
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 ** 2)).toFixed(1)} MB`;
}

function formatModifiedDate(modifiedAt: number | null) {
  if (modifiedAt === null) return "—";
  const date = new Date(modifiedAt * 1000);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function ExportTreeChildren({ node, depth, selectionStats, expandedPaths, onToggleSelected, onToggleExpanded }: ExportTreeRowProps) {
  const expanded = expandedPaths.has(node.path);
  const childrenPresence = useMotionPresence(expanded, "fast");
  if (!childrenPresence.isPresent) return null;

  return <div
    className="instance-export-tree-children fable-motion-presence fable-motion-expandable"
    data-motion-phase={childrenPresence.phase}
    aria-hidden={childrenPresence.isInert || undefined}
    inert={childrenPresence.isInert}
  >
    <div className="instance-export-tree-children-inner">
      {node.children.map((child) => <ExportTreeRow
        key={child.path}
        node={child}
        depth={depth + 1}
        selectionStats={selectionStats}
        expandedPaths={expandedPaths}
        onToggleSelected={onToggleSelected}
        onToggleExpanded={onToggleExpanded}
      />)}
    </div>
  </div>;
}

function ExportTreeRow({ node, depth, selectionStats, expandedPaths, onToggleSelected, onToggleExpanded }: ExportTreeRowProps) {
  const { t } = useTranslation("instances");
  const stats = selectionStats.get(node.path);
  const expanded = expandedPaths.has(node.path);
  const hasChildren = node.isDirectory && node.children.length > 0;
  const toggle = () => onToggleSelected(node, !stats?.checked);
  return <>
    <div className="instance-export-tree-row" style={{ paddingLeft: `${12 + depth * 18}px` }}>
      <input
        type="checkbox"
        checked={stats?.checked ?? false}
        ref={(element) => { if (element) element.indeterminate = Boolean(stats?.indeterminate); }}
        onChange={(event) => onToggleSelected(node, event.target.checked)}
        aria-label={t("detail.export.includeName", { name: node.name })}
      />
      {node.isDirectory
        ?         <button type="button" className="instance-export-tree-chevron" aria-label={t(expanded ? "detail.export.collapseName" : "detail.export.expandName", { name: node.name })} onClick={() => onToggleExpanded(node.path)}>
          {hasChildren ? expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} /> : <span />}
        </button>
        : <span className="instance-export-tree-chevron-spacer" />}
      {node.isDirectory ? <Folder size={15} className="is-folder" aria-hidden="true" /> : <FileText size={15} aria-hidden="true" />}
      <button type="button" className="instance-export-tree-name" onClick={node.isDirectory ? toggle : undefined} disabled={!node.isDirectory}>
        {node.name}
      </button>
      {node.isDirectory && node.fileCount > 0 ? <small className="instance-export-tree-count">{stats?.selectedFileCount ?? 0}/{node.fileCount}</small> : null}
      <small className="instance-export-tree-size">{formatExportSize(node.sizeBytes)}</small>
    </div>
    {hasChildren ? <ExportTreeChildren
      node={node}
      depth={depth + 1}
      selectionStats={selectionStats}
      expandedPaths={expandedPaths}
      onToggleSelected={onToggleSelected}
      onToggleExpanded={onToggleExpanded}
    /> : null}
  </>;
}

export function InstanceDetail({ instance, initialSection = "Content", initialSessionState, onSessionStateChange, launchState, gameStateReady, onOpenSettings, onBack, onLaunch, onOpenConsole, onStop, onRename, onDuplicate, onRepair, onDelete, onRemoveContent, onSyncContentIcons, onSetContentEnabled, onUploadMods, onCheckContentUpdates, onEnsureFabricApi, onUpdateContent, onContentUpdated, onContentUpdateFailed, onUpdatesCompleted, logs, onRefreshLogs, onBrowseContent, onShowToast }: InstanceDetailProps) {
  const { t } = useTranslation("instances");
  const [section, setSection] = useState<DetailSection>(initialSessionState?.section ?? initialSection);
  const currentInstanceId = useRef(instance.id);
  const [contentCategory, setContentCategory] = useState<InstanceContentCategory>(initialSessionState?.contentCategory ?? "Mods");
  const activeContentCategory = instance.loader === "vanilla" && contentCategory === "Mods"
    ? "Resource Packs"
    : contentCategory;
  const [relativePath, setRelativePath] = useState(initialSessionState?.relativePath ?? "");
  const [files, setFiles] = useState<InstanceFileEntry[]>([]);
  const [fileSearch, setFileSearch] = useState(initialSessionState?.fileSearch ?? "");
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [contentFiles, setContentFiles] = useState<ListedContentFile[]>([]);
  const [contentRefreshKey, setContentRefreshKey] = useState(0);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [worlds, setWorlds] = useState<InstanceFileEntry[]>([]);
  const [worldsLoading, setWorldsLoading] = useState(false);
  const [worldsError, setWorldsError] = useState<string | null>(null);
  const [worldsRefreshKey, setWorldsRefreshKey] = useState(0);
  const [snapshotBackupDirectory, setSnapshotBackupDirectory] = useState<string | null>(null);
  const [snapshotBackupDirectoryLoading, setSnapshotBackupDirectoryLoading] = useState(false);
  const [snapshotBackupDirectoryError, setSnapshotBackupDirectoryError] = useState(false);
  const [worldImportOpen, setWorldImportOpen] = useState(false);
  const [worldActionBusy, setWorldActionBusy] = useState(false);
  const [worldRemovalTarget, setWorldRemovalTarget] = useState<InstanceFileEntry | null>(null);
  const [contentRemovalTarget, setContentRemovalTarget] = useState<Instance["installedContent"] | null>(null);
  const [modRemovalBusy, setModRemovalBusy] = useState(false);
  const [uploadingMods, setUploadingMods] = useState(false);
  const [contentUpdateChecks, setContentUpdateChecks] = useState<ContentUpdateCheck[]>([]);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [fabricApiMessage, setFabricApiMessage] = useState<string | null>(null);
  const [updatingContentId, setUpdatingContentId] = useState<string | null>(null);
  const [updatingAll, setUpdatingAll] = useState(false);
  const [updateMessage, setUpdateMessage] = useState<string | null>(null);
  const [versionSelectionTarget, setVersionSelectionTarget] = useState<InstalledContent | null>(null);
  const [compatibleVersions, setCompatibleVersions] = useState<CompatibleContentVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const autoCheckedInstance = useRef<string | null>(null);
  const autoCheckedFabricApiInstance = useRef<string | null>(null);
  const onEnsureFabricApiRef = useRef(onEnsureFabricApi);
  onEnsureFabricApiRef.current = onEnsureFabricApi;
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [duplicateName, setDuplicateName] = useState(`${instance.name} Copy`);
  const [duplicateIcon, setDuplicateIcon] = useState(instance.icon ?? "");
  const [copyContent, setCopyContent] = useState(true);
  const [copyWorlds, setCopyWorlds] = useState(true);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [exportProgress, setExportProgress] = useState<ArchiveProgress | null>(null);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [exportTreeLoading, setExportTreeLoading] = useState(false);
  const [exportEntries, setExportEntries] = useState<ExportFileEntry[]>([]);
  const [exportSelectedPaths, setExportSelectedPaths] = useState<Set<string>>(new Set());
  const [exportExpandedPaths, setExportExpandedPaths] = useState<Set<string>>(new Set());
  const [exportPackName, setExportPackName] = useState(instance.name);
  const [exportPackVersion, setExportPackVersion] = useState("1.0.0");
  const [exportIconPath, setExportIconPath] = useState<string | null>(null);
  const [exportIconPreview, setExportIconPreview] = useState<string | null>(null);
  const [exportIconSize, setExportIconSize] = useState(0);
  const [exportDialogError, setExportDialogError] = useState<string | null>(null);
  const [exportIconLoading, setExportIconLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const running = launchState === "running";
  const busy = launchState === "launching" || launchState === "stopping";
  const managedVersionUnresolved = instance.versionPolicy !== "pinned" && !instance.versionResolved;
  const managedVersionWarning = instance.versionUpdateErrorCode
    ? (() => {
        switch (instance.versionUpdateErrorCode) {
          case "check_failed": return t("card.versionWarnings.check_failed");
          case "latest_release_unavailable": return t("card.versionWarnings.latest_release_unavailable");
          case "latest_snapshot_unavailable": return t("card.versionWarnings.latest_snapshot_unavailable");
          case "candidate_unverified": return t("card.versionWarnings.candidate_unverified");
          case "update_waiting": return t("card.versionWarnings.update_waiting");
          case "target_older": return t("card.versionWarnings.target_older");
          case "comparison_unavailable": return t("card.versionWarnings.comparison_unavailable");
          case "installation_unverified": return t("card.versionWarnings.installation_unverified");
          case "automatic_update_failed": return t("card.versionWarnings.automatic_update_failed");
          case "cached_metadata_stale": return t("card.versionWarnings.cached_metadata_stale");
        }
      })()
    : instance.versionResolved && instance.versionUpdateError
      ? t("card.versionWarnings.check_failed")
      : null;
  const displayedVersion = instance.minecraftVersion || t(
    instance.versionUpdateError || instance.versionResolved
      ? "card.versionUnavailable"
      : "detail.checkingVersion",
  );
  const formatLastPlayedLabel = (timestamp: number | null) => {
    if (!timestamp) return t("detail.neverPlayed");
    const elapsed = Math.max(0, Date.now() - timestamp * 1000);
    const days = Math.floor(elapsed / 86_400_000);
    if (days < 1) return t("detail.lastPlayedToday");
    if (days < 30) return t("detail.lastPlayedDaysAgo", { count: days });
    const months = Math.floor(days / 30);
    if (months < 12) return t("detail.lastPlayedMonthsAgo", { count: months });
    return t("detail.lastPlayedYearsAgo", { count: Math.floor(months / 12) });
  };
  const gameDirectoryName = instance.gameDirectory.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? instance.gameDirectory;
  const exportTree = useMemo(() => buildExportTree(exportEntries), [exportEntries]);
  const exportSelectionStats = useMemo(
    () => getExportSelectionStats(exportTree, exportSelectedPaths),
    [exportTree, exportSelectedPaths],
  );
  const exportSelectableCount = useMemo(
    () => exportEntries.filter((entry) => !entry.isDirectory || entry.fileCount === 0).length,
    [exportEntries],
  );
  const exportEstimate = useMemo(
    () => estimateExportSize(exportEntries, exportSelectedPaths, exportIconSize),
    [exportEntries, exportSelectedPaths, exportIconSize],
  );
  const toggleExportSelection = (node: ExportTreeNode, selected: boolean) => {
    setExportSelectedPaths((current) => setExportNodeSelection(node, current, selected));
    setExportDialogError(null);
  };
  const toggleExportExpanded = (path: string) => {
    setExportExpandedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  useEffect(() => {
    onSessionStateChange?.({
      instanceId: instance.id,
      section,
      contentCategory,
      relativePath,
      fileSearch,
      canHibernate: !worldImportOpen
        && !worldActionBusy
        && worldRemovalTarget === null
        && contentRemovalTarget === null
        && !modRemovalBusy
        && !uploadingMods
        && !checkingUpdates
        && updatingContentId === null
        && !updatingAll
        && versionSelectionTarget === null
        && !versionsLoading
        && !duplicateOpen
        && !archiveBusy
        && exportProgress === null
        && !exportDialogOpen
        && !exportTreeLoading
        && !exportIconLoading
        && !filesLoading
        && !contentLoading
        && !worldsLoading
        && !snapshotBackupDirectoryLoading
        && !logsLoading,
    });
  }, [
    archiveBusy,
    checkingUpdates,
    contentCategory,
    contentLoading,
    contentRemovalTarget,
    duplicateOpen,
    exportDialogOpen,
    exportIconLoading,
    exportProgress,
    exportTreeLoading,
    fileSearch,
    filesLoading,
    instance.id,
    logsLoading,
    modRemovalBusy,
    onSessionStateChange,
    relativePath,
    section,
    snapshotBackupDirectoryLoading,
    updatingAll,
    updatingContentId,
    uploadingMods,
    versionSelectionTarget,
    versionsLoading,
    worldActionBusy,
    worldImportOpen,
    worldRemovalTarget,
    worldsLoading,
  ]);

  useEffect(() => {
    if (currentInstanceId.current === instance.id) return;
    currentInstanceId.current = instance.id;
    setContentUpdateChecks([]);
    setUpdateMessage(null);
    setCheckingUpdates(false);
    setUpdatingContentId(null);
    setUpdatingAll(false);
    setSection("Content");
    setContentCategory(instance.loader === "vanilla" ? "Resource Packs" : "Mods");
    setRelativePath("");
    setFileSearch("");
  }, [instance.id]);

  useEffect(() => {
    if (!isTauri()) return;
    void onSyncContentIcons(instance.id).catch((error: unknown) => {
      console.warn("Unable to synchronize cached Modrinth content icons", error);
    });
  }, [instance.id]);

  const loadFiles = async () => {
    if (!isTauri()) {
      setFilesError(t("detail.errors.filesDesktopOnly"));
      return;
    }
    setFilesLoading(true);
    setFilesError(null);
    try {
      const entries = await invoke<InstanceFileEntry[]>("list_instance_files", {
        instanceId: instance.id,
        relativePath,
      });
      setFiles(entries);
    } catch (error) {
      setFilesError(t("detail.errors.filesRead"));
    } finally {
      setFilesLoading(false);
    }
  };

  useEffect(() => {
    if (section === "Files") void loadFiles();
  }, [instance.id, section, relativePath]);

  useEffect(() => {
    if (section !== "Content" || !isTauri()) return;
    let active = true;
    setContentLoading(true);
    setContentError(null);
    const listCategory = async (category: FileContentCategory): Promise<ListedContentFile[]> => {
      if (category === "Data Packs") {
        const listFiles = async (relativePath: string) => {
          try {
            return await invoke<InstanceFileEntry[]>("list_instance_files", { instanceId: instance.id, relativePath });
          } catch (reason) {
            if (typeof reason === "string" && reason.includes("folder does not exist")) return [];
            throw reason;
          }
        };
        const saves = await listFiles("saves");
        const entries = await Promise.all(saves.filter((entry) => entry.isDirectory).map((world) =>
          listFiles(`saves/${world.name}/datapacks`),
        ));
        return entries.flat().map((entry) => ({ entry, category }));
      }
      try {
        const entries = await invoke<InstanceFileEntry[]>("list_instance_files", { instanceId: instance.id, relativePath: contentDirectories[category] });
        return entries.map((entry) => ({ entry, category }));
      } catch (reason) {
        if (typeof reason === "string" && reason.includes("folder does not exist")) return [];
        throw reason;
      }
    };
    const categories: FileContentCategory[] = [activeContentCategory];
    void Promise.all(categories.map(listCategory))
      .then((entries) => { if (active) setContentFiles(entries.flat()); })
      .catch(() => {
        if (!active) return;
        setContentError(t("detail.errors.contentRead"));
      })
      .finally(() => { if (active) setContentLoading(false); });
    return () => { active = false; };
  }, [instance.id, instance.installedContent, section, activeContentCategory, contentRefreshKey]);

  useEffect(() => {
    if (section !== "Worlds" || !isTauri()) return;
    let active = true;
    setWorldsLoading(true);
    setWorldsError(null);
    void invoke<InstanceFileEntry[]>("list_instance_files", { instanceId: instance.id, relativePath: "saves" })
      .then((entries) => { if (active) setWorlds(entries.filter((entry) => entry.isDirectory)); })
      .catch((reason: unknown) => {
        if (!active) return;
        if (typeof reason === "string" && reason.includes("folder does not exist")) setWorlds([]);
        else setWorldsError(t("detail.errors.worldsRead"));
      })
      .finally(() => { if (active) setWorldsLoading(false); });
    return () => { active = false; };
  }, [instance.id, section, worldsRefreshKey]);

  useEffect(() => {
    if (section !== "Worlds" || instance.managedInstance !== "latest_snapshot" || !isTauri()) {
      setSnapshotBackupDirectory(null);
      setSnapshotBackupDirectoryLoading(false);
      setSnapshotBackupDirectoryError(false);
      return;
    }
    let active = true;
    setSnapshotBackupDirectoryLoading(true);
    setSnapshotBackupDirectoryError(false);
    void invoke<string>("get_snapshot_world_backup_directory", { instanceId: instance.id })
      .then((directory) => {
        if (active) setSnapshotBackupDirectory(directory);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        console.error("Unable to retrieve the snapshot world backup location.", reason);
        setSnapshotBackupDirectoryError(true);
      })
      .finally(() => {
        if (active) setSnapshotBackupDirectoryLoading(false);
      });
    return () => { active = false; };
  }, [instance.id, instance.managedInstance, section]);

  const openFolder = async () => {
    if (!isTauri()) {
      onShowToast(t("detail.errors.folderDesktopOnly"));
      return;
    }
    try {
      await invoke("open_instance_folder", { instanceId: instance.id });
    } catch (error) {
      onShowToast(t("detail.errors.openFolder"));
    }
  };

  const importWorld = async (archive: boolean) => {
    if (!isTauri()) {
      onShowToast(t("detail.errors.worldImportDesktopOnly"));
      return;
    }
    setWorldActionBusy(true);
    try {
      const selected = await open(archive
        ? { multiple: false, title: t("detail.worlds.importArchiveTitle"), filters: [{ name: t("detail.worlds.zipArchives"), extensions: ["zip"] }] }
        : { multiple: false, directory: true, title: t("detail.worlds.importFolderTitle") });
      if (!selected || Array.isArray(selected)) return;
      const worldName = await invoke<string>("import_instance_world", {
        instanceId: instance.id,
        source: selected,
        archive,
      });
      setWorldImportOpen(false);
      setWorldsRefreshKey((value) => value + 1);
      onShowToast(t("detail.worlds.imported", { name: worldName }));
    } catch (error) {
      onShowToast(t("detail.errors.worldImport"));
    } finally {
      setWorldActionBusy(false);
    }
  };

  const exportWorld = async (world: InstanceFileEntry) => {
    if (!isTauri()) {
      onShowToast(t("detail.errors.worldExportDesktopOnly"));
      return;
    }
    let destination: string | null;
    try {
      destination = await save({
        defaultPath: `${world.name.replace(/[<>:"/\\|?*]/g, "_")}.zip`,
        filters: [{ name: t("detail.worlds.zipArchive"), extensions: ["zip"] }],
      });
    } catch (error) {
      onShowToast(t("detail.errors.worldExportDialog"));
      return;
    }
    if (!destination) return;
    setWorldActionBusy(true);
    try {
      await invoke("export_instance_world", {
        instanceId: instance.id,
        worldName: world.name,
        destination,
      });
      onShowToast(t("detail.worlds.exported", { name: world.name }));
    } catch (error) {
      onShowToast(t("detail.errors.worldExport"));
    } finally {
      setWorldActionBusy(false);
    }
  };

  const deleteWorld = async () => {
    if (!worldRemovalTarget) return;
    setWorldActionBusy(true);
    try {
      await invoke("delete_instance_world", {
        instanceId: instance.id,
        worldName: worldRemovalTarget.name,
      });
      setWorlds((current) => current.filter((world) => world.path !== worldRemovalTarget.path));
      setWorldRemovalTarget(null);
      onShowToast(t("detail.worlds.deleted", { name: worldRemovalTarget.name }));
    } catch (error) {
      onShowToast(t("detail.errors.worldDelete"));
    } finally {
      setWorldActionBusy(false);
    }
  };

  const parentPath = relativePath.split("/").slice(0, -1).join("/");
  const displayedFiles = files.filter((entry) => entry.name.toLocaleLowerCase().includes(fileSearch.trim().toLocaleLowerCase()));
  const displayedFilesSize = displayedFiles.reduce((total, entry) => total + (entry.isDirectory ? 0 : entry.size ?? 0), 0);
  const iconSource = getInstanceIconUrl(instance.icon);
  const seenContentIds = new Set<string>();
  const contentRows: InstanceContentRow[] = contentFiles.flatMap(({ entry, category }) => {
    if (entry.isDirectory) return [];
    if (category === "Mods" && !/\.jar(?:\.disabled)?$/i.test(entry.name)) return [];
    const contentType = contentTypeByCategory[category];
    const record = instance.installedContent.find((content) => content.contentType === contentType && (
      content.installedFiles.includes(entry.path)
      || content.fileName === entry.name
    )) ?? null;
    if (record && seenContentIds.has(record.id)) return [];
    if (record) seenContentIds.add(record.id);
    const updateCheck = record ? contentUpdateChecks.find((check) => check.contentId === record.id) : undefined;
    return [{ entry, category, record, updateCheck }];
  });
  const categoryContentType = contentTypeByCategory[activeContentCategory];
  const staleContentRows: InstanceContentRow[] = instance.installedContent
    .filter((record) => record.contentType === categoryContentType && !seenContentIds.has(record.id))
    .map((record) => ({
      entry: {
        name: record.fileName,
        path: record.installedFiles[0] ?? record.fileName,
        isDirectory: false,
        size: null,
        modifiedAt: null,
      },
      category: activeContentCategory,
      record,
      updateCheck: contentUpdateChecks.find((check) => check.contentId === record.id),
      missingFile: true,
    }));
  contentRows.push(...staleContentRows);

  const uploadModFiles = async () => {
    if (!isTauri()) {
      onShowToast(t("detail.errors.modUploadDesktopOnly"));
      return;
    }
    setUploadingMods(true);
    try {
      const selected = await open({
        multiple: true,
        title: t("detail.modUploadTitle"),
        filters: [{ name: t("detail.modJarFilter"), extensions: ["jar"] }],
      });
      const paths = typeof selected === "string" ? [selected] : selected ?? [];
      if (!paths.length) return;
      await onUploadMods(paths);
      setContentCategory("Mods");
      setContentRefreshKey((current) => current + 1);
    } catch (reason) {
      onShowToast(t("detail.errors.modUpload"));
    } finally {
      setUploadingMods(false);
    }
  };

  const refreshLogs = async () => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      await onRefreshLogs();
    } catch (reason) {
      setLogsError(t("detail.errors.logsRefresh"));
    } finally {
      setLogsLoading(false);
    }
  };

  useEffect(() => {
    if (section === "Logs") void refreshLogs();
  }, [section, instance.id]);

  const removeSelectedContent = async () => {
    if (!contentRemovalTarget) return;
    setModRemovalBusy(true);
    try {
      for (const record of contentRemovalTarget) {
        await onRemoveContent(instance.id, record.id);
        setContentFiles((current) => current.filter(({ entry }) => !record.installedFiles.includes(entry.path)));
      }
      setContentRemovalTarget(null);
    } catch (error) {
      onShowToast(typeof error === "string" ? error : "Unable to remove this content.");
    } finally {
      setModRemovalBusy(false);
    }
  };

  const summarizeUpdateCheck = (results: ContentUpdateCheck[]) => {
    const updates = results.filter((result) => result.status === "updateAvailable").length;
    const unable = results.filter((result) => result.status === "unableToCheck").length;
    const incompatible = results.filter((result) => result.status === "incompatible").length;
    if (unable) return t("detail.updateSummary.unable");
    if (updates) return t("detail.updateSummary.updates", { count: updates });
    if (incompatible) return t("detail.updateSummary.incompatible", { count: incompatible });
    return results.length ? t("detail.updateSummary.current") : t("detail.updateSummary.noSupported");
  };

  const checkForUpdates = async () => {
    if (checkingUpdates || updatingAll || !isTauri()) return;
    setCheckingUpdates(true);
    setUpdateMessage(null);
    try {
      const results = await onCheckContentUpdates(instance.id);
      setContentUpdateChecks(results);
      setUpdateMessage(summarizeUpdateCheck(results));
    } catch (reason) {
      setContentUpdateChecks([]);
      setUpdateMessage(t("detail.errors.checkUpdates"));
    } finally {
      setCheckingUpdates(false);
    }
  };

  useEffect(() => {
    if (section !== "Content" || autoCheckedInstance.current === instance.id) return;
    autoCheckedInstance.current = instance.id;
    void checkForUpdates();
  }, [instance.id, section]);

  useEffect(() => {
    if (section !== "Content" || instance.loader !== "fabric" || instance.status !== "ready" || running || !isTauri()) return;
    const checkKey = `${instance.id}:${instance.minecraftVersion}:${instance.loaderVersion ?? ""}`;
    if (autoCheckedFabricApiInstance.current === checkKey) return;
    autoCheckedFabricApiInstance.current = checkKey;
    let active = true;
    setFabricApiMessage(t("detail.fabric.checking"));
    void onEnsureFabricApiRef.current(instance.id)
      .then((result) => {
        if (!active) return;
        setFabricApiMessage(result.alreadyInstalled ? t("detail.fabric.upToDate") : t("detail.fabric.installed"));
        setContentRefreshKey((current) => current + 1);
      })
      .catch(() => {
        if (!active) return;
        autoCheckedFabricApiInstance.current = null;
        setFabricApiMessage(t("detail.errors.fabricInstall"));
      });
    return () => { active = false; };
  }, [instance.id, instance.loader, instance.loaderVersion, instance.minecraftVersion, instance.status, section, running]);

  const openVersionChooser = async (record: InstalledContent) => {
    setVersionSelectionTarget(record);
    setCompatibleVersions([]);
    setVersionsError(null);
    setVersionsLoading(true);
    try {
      const versions = await invoke<CompatibleContentVersion[]>("get_compatible_content_versions", {
        instanceId: instance.id,
        contentId: record.id,
      });
      setCompatibleVersions(versions);
    } catch (reason) {
      setVersionsError(t("detail.versions.loadError"));
    } finally {
      setVersionsLoading(false);
    }
  };

  const installSelectedVersion = async (version: CompatibleContentVersion) => {
    const record = versionSelectionTarget;
    if (!record || updatingContentId || updatingAll) return;
    setUpdatingContentId(record.id);
    setUpdateMessage(null);
    try {
      const result = await onUpdateContent(instance.id, record.id, version.versionId);
      if (result.alreadyInstalled) {
        setUpdateMessage(t("detail.updateMessages.versionAlreadyInstalled", { version: version.version }));
      } else {
        setContentUpdateChecks((current) => current.filter((item) => item.contentId !== record.id));
        setUpdateMessage(t("detail.updateMessages.installed", { name: record.name, version: version.version }));
        onContentUpdated(instance.id, record.name, record.id, version.version);
      }
      setContentRefreshKey((current) => current + 1);
      setVersionSelectionTarget(null);
    } catch (reason) {
      onContentUpdateFailed(instance.id, record.name, record.id);
      setUpdateMessage(t("detail.errors.updateFailed"));
    } finally {
      setUpdatingContentId(null);
    }
  };

  const refreshContent = () => {
    setContentRefreshKey((current) => current + 1);
    void checkForUpdates();
  };

  const updateOne = async (check: ContentUpdateCheck) => {
    if (updatingContentId || updatingAll || !check.latestVersionId) return;
    setUpdatingContentId(check.contentId);
    setUpdateMessage(null);
    try {
      const result = await onUpdateContent(instance.id, check.contentId);
      const updated = result.instance.installedContent.find((item) => item.projectId === check.projectId
        && item.contentType === check.contentType
        && (check.contentType !== "datapack" || item.worldName === instance.installedContent.find((old) => old.id === check.contentId)?.worldName));
      if (result.alreadyInstalled) {
        setUpdateMessage(t("detail.updateMessages.alreadyCurrent", { version: check.currentVersion }));
      } else {
        setContentUpdateChecks((current) => current.filter((item) => item.contentId !== check.contentId));
        setUpdateMessage(t("detail.updateMessages.updated", { version: updated?.version ?? check.latestVersion }));
        onContentUpdated(instance.id, updated?.name ?? check.projectId, check.contentId, updated?.version ?? check.latestVersion ?? "latest");
      }
    } catch (reason) {
      onContentUpdateFailed(instance.id, instance.installedContent.find((item) => item.id === check.contentId)?.name ?? check.projectId, check.contentId);
      setUpdateMessage(t("detail.errors.updateFailed"));
    } finally {
      setUpdatingContentId(null);
    }
  };

  const updateAll = async () => {
    if (checkingUpdates || updatingAll || updatingContentId || !isTauri()) return;
    setUpdatingAll(true);
    setUpdateMessage(null);
    try {
      const checks = await onCheckContentUpdates(instance.id, false);
      setContentUpdateChecks(checks);
      const pending = checks.filter((check) => check.status === "updateAvailable" && check.latestVersionId);
      let updatedCount = 0;
      let currentCount = checks.filter((check) => check.status === "upToDate").length;
      let failedCount = checks.filter((check) => check.status === "unableToCheck").length;
      let skippedCount = checks.filter((check) => check.status === "incompatible").length;
      let firstFailure: string | null = null;
      for (const check of pending) {
        try {
          const result = await onUpdateContent(instance.id, check.contentId);
          if (result.alreadyInstalled) currentCount += 1;
          else updatedCount += 1;
        } catch (reason) {
          failedCount += 1;
          firstFailure ??= t("detail.errors.updateFailed");
        }
      }
      setContentUpdateChecks([]);
      const counts = t("detail.updateSummary.counts", { updated: updatedCount, current: currentCount, failed: failedCount, skipped: skippedCount });
      setUpdateMessage(firstFailure ? t("detail.updateSummary.withFailure", { counts, firstFailure }) : counts);
      if (pending.length) onUpdatesCompleted(instance.id, updatedCount, failedCount);
    } catch (reason) {
      setUpdateMessage(t("detail.errors.checkUpdates"));
    } finally {
      setUpdatingAll(false);
    }
  };

  const submitDuplicate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setArchiveBusy(true);
    setArchiveError(null);
    try {
      await onDuplicate(duplicateName.trim(), duplicateIcon.trim() || null, copyContent, copyWorlds);
      setDuplicateOpen(false);
    } catch (error) {
      setArchiveError(t("detail.errors.duplicate"));
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleInstanceAction = (action: InstanceAction) => {
    if (action === "export") void openExportDialog();
    if (action === "duplicate") {
      setDuplicateName(`${instance.name} Copy`);
      setDuplicateIcon(instance.icon ?? "");
      setArchiveError(null);
      setDuplicateOpen(true);
    }
    if (action === "rename") onRename();
    if (action === "repair") onRepair();
    if (action === "delete") onDelete();
  };

  const openExportDialog = async () => {
    if (!isTauri()) {
      onShowToast(t("detail.errors.archiveDesktopOnly"));
      return;
    }
    setExportPackName(instance.name);
    const existingPackVersion = instance.installedContent.find((item) => item.contentType === "modpack")?.version;
    setExportPackVersion(existingPackVersion && isValidPackVersion(existingPackVersion) ? existingPackVersion : "1.0.0");
    setExportIconPath(null);
    setExportIconPreview(null);
    setExportIconSize(0);
    setExportDialogError(null);
    setExportEntries([]);
    setExportSelectedPaths(new Set());
    setExportExpandedPaths(new Set());
    setExportTreeLoading(true);
    setExportDialogOpen(true);
    try {
      const entries = await invoke<ExportFileEntry[]>("get_instance_export_entries", { instanceId: instance.id });
      setExportEntries(entries);
      setExportSelectedPaths(new Set(entries.filter((entry) => !entry.isDirectory || entry.fileCount === 0).map((entry) => entry.path)));
    } catch (error) {
      setExportDialogError(t("detail.errors.inspectExport"));
    } finally {
      setExportTreeLoading(false);
    }
  };

  const chooseExportIcon = async () => {
    if (!isTauri()) {
      setExportDialogError(t("detail.errors.packIconDesktopOnly"));
      return;
    }
    setExportIconLoading(true);
    setExportDialogError(null);
    try {
      const selected = await open({
        multiple: false,
        title: t("detail.export.chooseIcon"),
        filters: [{ name: t("detail.export.imageFiles"), extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      if (!selected || Array.isArray(selected)) return;
      const preview = await invoke<{ dataUrl: string; sizeBytes: number }>("inspect_instance_export_icon", { path: selected });
      const image = new Image();
      image.src = preview.dataUrl;
      await image.decode();
      setExportIconPath(selected);
      setExportIconPreview(preview.dataUrl);
      setExportIconSize(preview.sizeBytes);
    } catch (error) {
      setExportDialogError(t("detail.errors.packIcon"));
    } finally {
      setExportIconLoading(false);
    }
  };

  const submitExport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (archiveBusy || exportTreeLoading) return;
    const nameError = validateExportPackName(exportPackName);
    if (nameError) {
      setExportDialogError(nameError);
      return;
    }
    if (!isValidPackVersion(exportPackVersion)) {
      setExportDialogError(t("detail.export.invalidVersion"));
      return;
    }
    if (exportSelectedPaths.size === 0) {
      setExportDialogError(t("detail.export.selectFiles"));
      return;
    }
    setArchiveBusy(true);
    let destination: string | null;
    try {
      destination = await save({
        defaultPath: safePackFileName(exportPackName, exportPackVersion),
        filters: [{ name: t("detail.export.archiveFilter"), extensions: ["fablepack"] }],
      });
    } catch (error) {
      setExportDialogError(t("detail.errors.exportDialog"));
      setArchiveBusy(false);
      return;
    }
    if (!destination) {
      setArchiveBusy(false);
      return;
    }
    setArchiveError(null);
    setExportDialogError(null);
    setExportProgress({ instanceId: instance.id, operation: "export", completed: 0, total: 0, currentFile: t("detail.export.preparingArchive") });
    let stopListening: () => void = () => {};
    try {
      stopListening = await listen<ArchiveProgress>("instance-archive-progress", (event) => {
        if (event.payload.instanceId === instance.id) setExportProgress(event.payload);
      });
      await invoke("export_instance", {
        instanceId: instance.id,
        destination,
        packName: exportPackName.trim(),
        packVersion: exportPackVersion.trim(),
        selectedPaths: Array.from(exportSelectedPaths),
        iconPath: exportIconPath,
      });
      setExportDialogOpen(false);
      onShowToast(t("detail.export.completed"));
    } catch (error) {
      setArchiveError(t("detail.errors.export"));
      setExportDialogError(t("detail.errors.export"));
    } finally {
      stopListening();
      setArchiveBusy(false);
      setExportProgress(null);
    }
  };

  const removalRecords = contentRemovalTarget ?? [];
  const removalTitle = removalRecords.length === 1 ? removalRecords[0].name : `${removalRecords.length} content items`;
  const removalMessage = removalRecords.length === 1
    ? t("detail.remove.confirmOne", { name: removalRecords[0].name, instanceName: instance.name, worldPrefix: removalRecords[0].contentType === "world" ? t("detail.remove.worldPrefix") : "" })
    : t("detail.remove.confirmMany", { count: removalRecords.length, instanceName: instance.name });

  return (
    <PageContainer className="instance-detail-page">
      <nav className="instance-detail-breadcrumb" aria-label={t("detail.breadcrumbAria")}>
        <button type="button" onClick={onBack}><ArrowLeft size={14} />{t("detail.breadcrumbLibrary")}</button>
        <span aria-hidden="true">/</span>
        <span>{instance.name} {displayedVersion}</span>
      </nav>
      <div className="instance-detail-workarea">
      <main className="instance-detail-panel">
        <header className="instance-detail-heading">
          <div className="instance-detail-identity">
            <div className="instance-detail-icon" aria-hidden="true">
              <Box size={36} strokeWidth={1.4} />
              {iconSource ? <InstanceIconImage icon={instance.icon} /> : null}
            </div>
            <div className="instance-detail-title-copy">
              <div className="instance-detail-title-line"><h2>{instance.name}</h2><button type="button" className="instance-detail-rename" aria-label={t("detail.overview.renameAccessible", { instanceName: instance.name })} title={t("detail.overview.rename")} onClick={onRename}><Pencil size={14} /></button></div>
              <div className="instance-detail-meta">
                <span><Tag size={12} />{formatLoader(instance.loader)} {displayedVersion}{instance.loaderVersion ? ` · ${instance.loaderVersion}` : ""}</span>
                <span><Box size={12} />{instance.status === "ready" ? t("detail.installed") : instance.status.replace(/_/g, " ")}</span>
                <span><Clock3 size={12} />{formatLastPlayedLabel(instance.lastPlayed)}</span>
              </div>
            </div>
          </div>
          <div className="instance-detail-actions">
            <Button type="button" variant="secondary" icon={<Terminal size={15} />} onClick={onOpenConsole}>{t("detail.actions.console")}</Button>
            <Button type="button" className="instance-detail-play" variant={running ? "danger" : "primary"} icon={running ? <Square size={15} /> : <Play size={15} />} onClick={running ? onStop : onLaunch} disabled={!gameStateReady || busy || (!running && (instance.status !== "ready" || managedVersionUnresolved))} isLoading={busy} aria-label={running ? t("detail.actions.stopInstance") : managedVersionUnresolved ? t("detail.actions.waitingForVersionVerification") : t("detail.actions.playInstance")}>
              {running ? t("detail.actions.stop") : launchState === "launching" ? t("detail.actions.launching") : launchState === "stopping" ? t("detail.actions.stopping") : managedVersionUnresolved ? t("detail.actions.waitingForVersion") : instance.status === "ready" ? t("detail.actions.play") : t("detail.actions.installFirst")}
            </Button>
            <Button type="button" className="instance-detail-settings" variant="secondary" icon={<Settings size={15} />} onClick={onOpenSettings} aria-label={t("detail.overview.settings")} title={t("detail.overview.settings")} />
          </div>
        </header>
        {instance.versionPolicy !== "pinned" ? <div className="managed-version-banner" role={managedVersionWarning || !instance.versionResolved ? "status" : undefined}>
          <span>{instance.versionPolicy === "latest_release" ? t("detail.versionPolicy.stable") : t("detail.versionPolicy.snapshot")}</span>
          {managedVersionWarning ? <span>{managedVersionWarning}</span> : !instance.versionResolved ? <span>{t("detail.versionPolicy.waiting")}</span> : null}
          {instance.managedTargetVersion ? <span>{t(instance.status === "installing" ? "card.updatingTo" : "card.updateAvailableTo", { version: instance.managedTargetVersion })}</span> : null}
        </div> : null}
        <nav className="instance-detail-tabs" aria-label={t("detail.sectionsAria")}>
          {([
            { key: "Content", label: t("detail.tabs.content"), icon: <Box size={16} /> },
            { key: "Files", label: t("detail.tabs.files"), icon: <Files size={16} /> },
            { key: "Worlds", label: t("detail.tabs.worlds"), icon: <Globe2 size={16} /> },
            { key: "Logs", label: t("detail.tabs.logs"), icon: <ScrollText size={16} /> },
            { key: "Share", label: t("detail.tabs.share"), icon: <Share2 size={16} /> },
          ] as const).map(({ key, label, icon }) => <button key={key} type="button" data-instance-detail-tab={key} className={section === key ? "active" : ""} onClick={() => setSection(key)} aria-current={section === key ? "page" : undefined}>{icon}<span>{label}</span></button>)}
        </nav>
        {section === "Content" ? <InstanceContentView
          instanceId={instance.id}
          minecraftVersion={instance.minecraftVersion}
          loader={formatLoader(instance.loader)}
          category={activeContentCategory}
          rows={contentRows}
          loading={contentLoading || uploadingMods}
          error={contentError}
          updateMessage={fabricApiMessage ?? updateMessage}
          checkingUpdates={checkingUpdates}
          updatingAll={updatingAll}
          updatingContentId={updatingContentId}
          canUpdateAll={contentUpdateChecks.some((check) => check.status === "updateAvailable" && Boolean(check.latestVersionId))}
          minecraftRunning={running}
          onCategoryChange={setContentCategory}
          onBrowseContent={onBrowseContent}
          onUploadFiles={() => void uploadModFiles()}
          onRefresh={refreshContent}
          onUpdateAll={() => void updateAll()}
          onUpdateOne={(check) => void updateOne(check)}
          onChooseVersion={(record) => void openVersionChooser(record)}
          onToggleEnabled={(record) => {
            void onSetContentEnabled(instance.id, record.id, record.enabled === false)
              .catch((reason: unknown) => onShowToast(typeof reason === "string" ? reason : "Unable to change mod state."));
          }}
          onRemove={(record) => setContentRemovalTarget([record])}
          onRemoveSelected={(records) => setContentRemovalTarget(records)}
        /> : null}

        {section === "Files" ? <section className="instance-files-section" aria-label={t("detail.files.sectionAria")}>
          <div className="instance-files-toolbar">
            <h3>{t("detail.tabs.files")}</h3>
            <div className="instance-files-toolbar-actions">
              <label className="instance-files-search">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  aria-label={t("detail.files.filter")}
                  placeholder={t("detail.files.filter")}
                  value={fileSearch}
                  onChange={(event) => setFileSearch(event.target.value)}
                />
              </label>
              <Button type="button" variant="secondary" icon={<FolderOpen size={16} />} iconOnly aria-label={t("detail.overview.openFolder")} title={t("detail.overview.openFolder")} onClick={() => void openFolder()} />
              <Button type="button" variant="secondary" icon={<RefreshCw size={16} />} iconOnly aria-label={t("detail.files.refresh")} title={t("detail.files.refresh")} onClick={() => void loadFiles()} disabled={filesLoading} />
            </div>
          </div>
          {relativePath ? <button type="button" className="instance-file-parent" onClick={() => setRelativePath(parentPath)}><ArrowLeft size={14} />{t("detail.files.parent")}</button> : null}
          {filesLoading ? <div className="instance-detail-state"><span className="instance-spin"><RefreshCw size={17} /></span>{t("detail.files.loading")}</div> : null}
          {!filesLoading && filesError ? <div className="instance-detail-state is-error"><strong>{t("detail.files.unavailable")}</strong><span>{filesError}</span></div> : null}
          {!filesLoading && !filesError ? <>
            <div className="instance-files-table-wrap">
              <table className="instance-files-table">
                <thead><tr><th scope="col">{t("detail.files.columns.name")}</th><th scope="col">{t("detail.files.columns.size")}</th><th scope="col">{t("detail.files.columns.modified")}</th></tr></thead>
                <tbody>
                  {displayedFiles.map((entry) => <tr key={entry.path}>
                    <td className="instance-files-name-cell">
                      {entry.isDirectory
                        ? <button type="button" className="instance-files-name is-directory" onClick={() => setRelativePath(entry.path)}><Folder size={16} aria-hidden="true" /><span>{entry.name}</span></button>
                        : <span className="instance-files-name"><FileText size={16} aria-hidden="true" /><span>{entry.name}</span></span>}
                    </td>
                    <td className="instance-files-size">{entry.isDirectory ? "—" : formatSize(entry.size)}</td>
                    <td className="instance-files-modified">{formatModifiedDate(entry.modifiedAt)}</td>
                  </tr>)}
                  {displayedFiles.length === 0 ? <tr><td className="instance-files-empty" colSpan={3}>{files.length === 0 ? t("detail.files.emptyFolder") : t("detail.files.noMatches")}</td></tr> : null}
                </tbody>
              </table>
            </div>
            <footer className="instance-files-footer">
              {t("detail.files.footer", { count: displayedFiles.length, size: formatSize(displayedFilesSize) })}
            </footer>
          </> : null}
        </section> : null}

        {section === "Worlds" ? <section className="instance-detail-subpage instance-worlds-section" aria-label={t("detail.worlds.sectionAria")}>
          <div className="instance-detail-subpage-heading">
            <div><h3>{t("detail.tabs.worlds")}</h3><p>{t("detail.worlds.description")}</p></div>
            <div className="instance-worlds-heading-actions">
              <Button type="button" variant="secondary" icon={<Plus size={15} />} onClick={() => setWorldImportOpen(true)}>{t("detail.worlds.add")}</Button>
              <Button type="button" variant="secondary" onClick={() => onBrowseContent("Worlds")}>{t("detail.worlds.browse")}</Button>
            </div>
          </div>
          {instance.managedInstance === "latest_snapshot" ? <div className="instance-detail-state instance-worlds-state snapshot-world-backup-note" role="note">
            <Folder size={18} />
            <strong>{t("detail.worlds.snapshotBackupTitle")}</strong>
            <span>{t("detail.worlds.snapshotBackupNotice")}</span>
            <span>{t("detail.worlds.snapshotBackupLocation")}</span>
            {snapshotBackupDirectoryLoading ? <span>{t("detail.worlds.snapshotBackupLocationLoading")}</span> : null}
            {!snapshotBackupDirectoryLoading && snapshotBackupDirectoryError ? <span className="is-error">{t("detail.worlds.snapshotBackupLocationError")}</span> : null}
            {!snapshotBackupDirectoryLoading && !snapshotBackupDirectoryError && snapshotBackupDirectory ? <code className="snapshot-world-backup-path">{snapshotBackupDirectory}</code> : null}
            <span>{t("detail.worlds.snapshotBackupRestore")}</span>
          </div> : null}
          {worldsLoading ? <div className="instance-detail-state instance-worlds-state">{t("detail.worlds.loading")}</div> : null}
          {!worldsLoading && worldsError ? <div className="instance-detail-state instance-worlds-state is-error"><strong>{t("detail.worlds.errorTitle")}</strong><span>{worldsError}</span></div> : null}
          {!worldsLoading && !worldsError && worlds.length === 0 ? <div className="instance-detail-state instance-worlds-state"><Folder size={18} /><strong>{t("detail.worlds.emptyTitle")}</strong><span>{t("detail.worlds.emptyMessage")}</span></div> : null}
          {!worldsLoading && !worldsError && worlds.length ? <div className="instance-world-list">{worlds.map((world) => <div className="instance-world-row" key={world.path}>
            <span className="instance-world-name"><Folder size={16} aria-hidden="true" /><span>{world.name}</span></span>
            <small>{formatModifiedDate(world.modifiedAt)}</small>
            <span className="instance-world-actions">
              <Button type="button" variant="secondary" icon={<Download size={14} />} iconOnly aria-label={t("detail.worlds.downloadWorldAria", { name: world.name })} title={t("detail.worlds.downloadWorld")} onClick={() => void exportWorld(world)} disabled={worldActionBusy} />
              <Button type="button" variant="danger" icon={<Trash2 size={14} />} iconOnly aria-label={t("detail.worlds.deleteWorldAria", { name: world.name })} title={t("detail.worlds.deleteWorld")} onClick={() => setWorldRemovalTarget(world)} disabled={worldActionBusy} />
            </span>
          </div>)}</div> : null}
        </section> : null}

        {section === "Logs" ? <section className="instance-detail-subpage instance-logs-page" aria-label={t("detail.logs.sectionAria")}>
          <div className="instance-detail-subpage-heading"><div><h3>{t("detail.logs.title")}</h3><p>{t("detail.logs.description", { instanceName: instance.name })}</p></div><Button type="button" variant="secondary" icon={<RefreshCw size={15} />} onClick={() => void refreshLogs()} disabled={logsLoading}>{logsLoading ? t("detail.logs.refreshing") : t("detail.logs.refresh")}</Button></div>
          {logsError ? <div className="instance-detail-state is-error">{logsError}</div> : null}
          {logsLoading && logs.length === 0 ? <div className="instance-detail-state">{t("detail.logs.loading")}</div> : null}
          {!logsLoading && !logsError && logs.length === 0 ? <div className="instance-detail-state"><ScrollText size={20} /><strong>{t("detail.logs.emptyTitle")}</strong><span>{t("detail.logs.emptyMessage")}</span></div> : null}
          {logs.length ? <pre className="instance-log-output">{logs.slice(-500).join("\n")}</pre> : null}
        </section> : null}

        {section === "Share" ? <section className="instance-detail-subpage" aria-label={t("detail.share.sectionAria")}>
          <div className="instance-detail-subpage-heading"><div><h3>{t("detail.tabs.share")}</h3><p>{t("detail.share.description", { instanceName: instance.name })}</p></div></div>
          <div className="instance-detail-state"><Share2 size={20} /><strong>{t("detail.share.unavailableTitle")}</strong><span>{t("detail.share.unavailableMessage")}</span></div>
        </section> : null}
      </main>
      <aside className="instance-detail-sidebar" aria-label={t("detail.overview.sectionAria")}>
        <section className="instance-overview-card">
          <h3>{t("detail.overview.title")}</h3>
          <dl>
            <div><dt>{t("detail.overview.name")}</dt><dd><span title={instance.name}>{instance.name}</span><button type="button" aria-label={t("detail.overview.renameAccessible", { instanceName: instance.name })} title={t("detail.overview.rename")} onClick={onRename}><Pencil size={13} /></button></dd></div>
            <div><dt>{t("detail.overview.gameVersion")}</dt><dd>{displayedVersion}</dd></div>
            <div><dt>{t("detail.overview.loader")}</dt><dd><span className="instance-overview-loader"><Box size={14} />{formatLoader(instance.loader)}{instance.loaderVersion ? ` ${instance.loaderVersion}` : ""}</span></dd></div>
            <div><dt>{t("detail.overview.gameDirectory")}</dt><dd><span title={instance.gameDirectory}>{gameDirectoryName}</span><button type="button" aria-label={t("detail.overview.openFolder")} title={t("detail.overview.openFolderTitle")} onClick={() => void openFolder()}><FolderOpen size={14} /></button></dd></div>
            <div><dt>{t("detail.overview.java")}</dt><dd>{instance.javaVersion ? t("detail.overview.javaVersion", { major: instance.javaVersion }) : t("detail.overview.javaAuto")}</dd></div>
            <div><dt>{t("detail.overview.memory")}</dt><dd>{t("detail.overview.memoryValue", { value: (instance.memoryMax / 1024).toFixed(instance.memoryMax % 1024 ? 1 : 0) })}</dd></div>
          </dl>
        </section>
        <section className="instance-manage-card">
          <h3>{t("detail.manage.title")}</h3>
          <button type="button" onClick={() => handleInstanceAction("duplicate")}><Copy size={16} />{t("detail.manage.duplicate")}</button>
          <button type="button" disabled={archiveBusy} onClick={() => void openExportDialog()}><Upload size={16} />{t("detail.manage.export")}</button>
          <button type="button" onClick={() => void openFolder()}><FolderOpen size={16} />{t("detail.manage.openFolder")}</button>
          <button type="button" onClick={() => {
            if (!navigator.clipboard?.writeText) {
              onShowToast(t("detail.manage.clipboardUnavailable"));
              return;
            }
            void navigator.clipboard.writeText(instance.gameDirectory)
              .then(() => onShowToast(t("detail.manage.pathCopied")))
              .catch((error: unknown) => onShowToast(typeof error === "string" ? error : t("detail.manage.copyFailed")));
          }}><Copy size={16} />{t("detail.manage.copyPath")}</button>
          <button type="button" className="danger" onClick={onDelete}><Trash2 size={16} />{t("detail.manage.delete")}</button>
          {exportProgress ? <p className="instance-manage-progress">{exportProgress.currentFile}</p> : null}
        </section>
      </aside>
      </div>
      <Modal isOpen={duplicateOpen} title={t("detail.duplicate.title")} onClose={() => { if (!archiveBusy) setDuplicateOpen(false); }}>
        <form className="instance-form" onSubmit={(event) => void submitDuplicate(event)}>
          <label><span>{t("detail.duplicate.name")}</span><input value={duplicateName} onChange={(event) => setDuplicateName(event.target.value)} maxLength={64} required autoFocus /></label>
          <label><span>{t("detail.duplicate.icon")}</span><input value={duplicateIcon} onChange={(event) => setDuplicateIcon(event.target.value)} maxLength={2048} placeholder={t("detail.duplicate.keepIcon")} /></label>
          <label className="snapshot-option"><input type="checkbox" checked={copyContent} onChange={(event) => setCopyContent(event.target.checked)} /><span>{t("detail.duplicate.copyContent")}</span></label>
          <label className="snapshot-option"><input type="checkbox" checked={copyWorlds} onChange={(event) => setCopyWorlds(event.target.checked)} /><span>{t("detail.duplicate.copyWorlds")}</span></label>
          <p className="instance-form-note">{t("detail.duplicate.note")}</p>
          {archiveError ? <p className="instance-form-error" role="alert">{archiveError}</p> : null}
          <div className="modal-actions"><Button type="button" variant="ghost" onClick={() => setDuplicateOpen(false)} disabled={archiveBusy}>{t("common:appMessages.cancel")}</Button><Button type="submit" disabled={archiveBusy || !duplicateName.trim()}>{archiveBusy ? t("detail.duplicate.duplicating") : t("detail.duplicate.action")}</Button></div>
        </form>
      </Modal>
      <Modal
        isOpen={exportDialogOpen}
        title={t("detail.export.title")}
        onClose={() => { if (!archiveBusy) setExportDialogOpen(false); }}
        className="export-instance-modal"
      >
        <form className="instance-export-form" onSubmit={(event) => void submitExport(event)}>
          <p className="instance-export-subtitle">{t("detail.export.subtitle")}</p>
          <div className="instance-export-identity">
            <button type="button" className="instance-export-icon-preview" onClick={() => void chooseExportIcon()} disabled={exportIconLoading || archiveBusy} aria-label={t("detail.export.chooseIcon")} title={t("detail.export.chooseIcon")}>
              {exportIconLoading ? <span className="instance-spin"><RefreshCw size={18} /></span> : <InstanceIconImage icon={exportIconPreview ?? instance.icon} fallback={<Box size={32} />} />}
              <span className="instance-export-icon-overlay"><ImagePlus size={15} /></span>
            </button>
            <label className="instance-export-field">
              <span>{t("detail.export.packName")}</span>
              <input value={exportPackName} maxLength={64} onChange={(event) => { setExportPackName(event.target.value); setExportDialogError(null); }} disabled={archiveBusy} />
            </label>
            <label className="instance-export-field instance-export-version-field">
              <span>{t("detail.export.packVersion")}</span>
              <input value={exportPackVersion} maxLength={64} onChange={(event) => { setExportPackVersion(event.target.value); setExportDialogError(null); }} disabled={archiveBusy} />
            </label>
          </div>
          <div className="instance-export-files-heading">
            <div><strong>{t("detail.export.configureFiles")}</strong><span>{t("detail.export.folderSizeNote")}</span></div>
            <div className="instance-export-estimate"><span>{t("detail.export.estimatedSize")}</span><strong>{formatExportSize(exportEstimate)}</strong></div>
          </div>
          <div className="instance-export-tree">
            <div className="instance-export-tree-header">
              <label><input
                type="checkbox"
                checked={exportSelectableCount > 0 && exportSelectedPaths.size === exportSelectableCount}
                ref={(element) => { if (element) element.indeterminate = exportSelectedPaths.size > 0 && exportSelectedPaths.size < exportSelectableCount; }}
                onChange={(event) => setExportSelectedPaths(event.target.checked
                  ? new Set(exportEntries.filter((entry) => !entry.isDirectory || entry.fileCount === 0).map((entry) => entry.path))
                  : new Set())}
                aria-label={t("detail.export.includeAll")}
              />{t("detail.export.columns.name")}</label>
              <span>{t("detail.export.columns.size")}</span>
            </div>
            {exportTreeLoading ? <div className="instance-export-tree-state"><span className="instance-spin"><RefreshCw size={16} /></span>{t("detail.export.scanning")}</div> : null}
            {!exportTreeLoading && exportTree.length === 0 && !exportDialogError ? <div className="instance-export-tree-state">{t("detail.export.noFiles")}</div> : null}
            {!exportTreeLoading ? <div className="instance-export-tree-content">
              {exportTree.map((node) => <ExportTreeRow
                key={node.path}
                node={node}
                depth={0}
                selectionStats={exportSelectionStats}
                expandedPaths={exportExpandedPaths}
                onToggleSelected={toggleExportSelection}
                onToggleExpanded={toggleExportExpanded}
              />)}
            </div> : null}
          </div>
          {exportDialogError ? <p className="instance-form-error" role="alert">{exportDialogError}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setExportDialogOpen(false)} disabled={archiveBusy}>{t("common:appMessages.cancel")}</Button>
            <Button type="submit" icon={<Upload size={15} />} disabled={archiveBusy || exportTreeLoading || exportSelectedPaths.size === 0}>
              {archiveBusy ? t("detail.export.exporting") : t("detail.export.action")}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal isOpen={exportProgress !== null} title={t("detail.export.progressTitle")} onClose={() => undefined}>
        {exportProgress ? <div className="instance-export-progress">
          <p>{exportProgress.currentFile}</p>
          <progress max={exportProgress.total || 1} value={exportProgress.completed} />
          <small>{exportProgress.total ? t("detail.export.percent", { percent: Math.round(exportProgress.completed / exportProgress.total * 100) }) : t("detail.export.preparing")}</small>
          {archiveError ? <p className="instance-form-error" role="alert">{archiveError}</p> : null}
        </div> : null}
      </Modal>
      <Modal isOpen={contentRemovalTarget !== null} title={t("detail.remove.title", { name: removalTitle || t("detail.remove.content") })} onClose={() => { if (!modRemovalBusy) setContentRemovalTarget(null); }}>
        <p>{removalMessage}</p>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setContentRemovalTarget(null)} disabled={modRemovalBusy}>{t("common:appMessages.cancel")}</Button>
          <Button type="button" variant="danger" onClick={() => void removeSelectedContent()} disabled={modRemovalBusy}>{modRemovalBusy ? t("detail.remove.removing") : t("detail.remove.action")}</Button>
        </div>
      </Modal>
      <Modal isOpen={worldImportOpen} title={t("detail.worlds.addModalTitle")} onClose={() => { if (!worldActionBusy) setWorldImportOpen(false); }}>
        <p>{t("detail.worlds.importHelp")}</p>
        <div className="modal-actions">
          <Button type="button" variant="secondary" onClick={() => void importWorld(false)} disabled={worldActionBusy}>{worldActionBusy ? t("detail.worlds.importing") : t("detail.worlds.chooseFolder")}</Button>
          <Button type="button" variant="secondary" onClick={() => void importWorld(true)} disabled={worldActionBusy}>{worldActionBusy ? t("detail.worlds.importing") : t("detail.worlds.chooseZip")}</Button>
          <Button type="button" variant="ghost" onClick={() => setWorldImportOpen(false)} disabled={worldActionBusy}>{t("common:appMessages.cancel")}</Button>
        </div>
      </Modal>
      <Modal isOpen={worldRemovalTarget !== null} title={t("detail.worlds.deleteWorld")} onClose={() => { if (!worldActionBusy) setWorldRemovalTarget(null); }}>
        <p>{t("detail.worlds.deleteConfirm", { name: worldRemovalTarget?.name ?? "" })}</p>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setWorldRemovalTarget(null)} disabled={worldActionBusy}>{t("common:appMessages.cancel")}</Button>
          <Button type="button" variant="danger" icon={<Trash2 size={15} />} onClick={() => void deleteWorld()} disabled={worldActionBusy}>{worldActionBusy ? t("detail.worlds.deleting") : t("detail.worlds.deleteWorld")}</Button>
        </div>
      </Modal>
      <Modal
        isOpen={versionSelectionTarget !== null}
        title={t("detail.versions.title", { name: versionSelectionTarget?.name ?? t("detail.remove.content") })}
        onClose={() => { if (!updatingContentId) setVersionSelectionTarget(null); }}
      >
        {versionsLoading ? <div className="instance-detail-state">{t("detail.versions.loading")}</div> : null}
        {versionsError ? <p className="instance-form-error" role="alert">{versionsError}</p> : null}
        {!versionsLoading && !versionsError && compatibleVersions.length === 0 ? <p>{t("detail.versions.empty")}</p> : null}
        <div className="instance-compatible-version-list">
          {compatibleVersions.map((version) => {
            const isCurrent = version.versionId === versionSelectionTarget?.versionId;
            const releaseDate = version.publishedAt.slice(0, 10);
            return <div className="instance-compatible-version" key={version.versionId}>
              <div>
                <strong>{version.version}{isCurrent ? ` · ${t("detail.versions.current")}` : ""}</strong>
                <small>{version.versionType} · Minecraft {version.gameVersions.join(", ") || "—"} · {version.loaders.join(", ") || "—"} · {releaseDate || t("detail.versions.dateUnavailable")}</small>
              </div>
              <Button
                type="button"
                variant={isCurrent ? "secondary" : "primary"}
                disabled={isCurrent || Boolean(updatingContentId)}
                isLoading={updatingContentId === versionSelectionTarget?.id && !isCurrent}
                onClick={() => void installSelectedVersion(version)}
              >{isCurrent ? t("detail.versions.installed") : t("detail.versions.install")}</Button>
            </div>;
          })}
        </div>
      </Modal>
    </PageContainer>
  );
}

function formatLoader(loader: Instance["loader"]) {
  return loaderLabels[loader];
}
