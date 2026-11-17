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
  launchState: MinecraftLaunchState;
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
        aria-label={`Include ${node.name}`}
      />
      {node.isDirectory
        ? <button type="button" className="instance-export-tree-chevron" aria-label={`${expanded ? "Collapse" : "Expand"} ${node.name}`} onClick={() => onToggleExpanded(node.path)}>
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

export function InstanceDetail({ instance, launchState, onOpenSettings, onBack, onLaunch, onOpenConsole, onStop, onRename, onDuplicate, onRepair, onDelete, onRemoveContent, onSyncContentIcons, onSetContentEnabled, onUploadMods, onCheckContentUpdates, onEnsureFabricApi, onUpdateContent, onContentUpdated, onContentUpdateFailed, onUpdatesCompleted, logs, onRefreshLogs, onBrowseContent, onShowToast }: InstanceDetailProps) {
  const [section, setSection] = useState<DetailSection>("Content");
  const [contentCategory, setContentCategory] = useState<InstanceContentCategory>("Mods");
  const activeContentCategory = instance.loader === "vanilla" && contentCategory === "Mods"
    ? "Resource Packs"
    : contentCategory;
  const [relativePath, setRelativePath] = useState("");
  const [files, setFiles] = useState<InstanceFileEntry[]>([]);
  const [fileSearch, setFileSearch] = useState("");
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
  const displayedVersion = instance.minecraftVersion || "Checking version";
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
      setFilesError("Instance files are available in the Fable desktop app.");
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
      setFilesError(typeof error === "string" ? error : "Unable to read this instance directory.");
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
      .catch((reason: unknown) => {
        if (!active) return;
        const message = typeof reason === "string" ? reason : "Unable to read installed content for this instance.";
        setContentError(message);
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
        const message = typeof reason === "string" ? reason : "Unable to read worlds for this instance.";
        if (message.includes("folder does not exist")) setWorlds([]);
        else setWorldsError(message);
      })
      .finally(() => { if (active) setWorldsLoading(false); });
    return () => { active = false; };
  }, [instance.id, section, worldsRefreshKey]);

  const openFolder = async () => {
    if (!isTauri()) {
      onShowToast("Opening instance folders is available in the Fable desktop app.");
      return;
    }
    try {
      await invoke("open_instance_folder", { instanceId: instance.id });
    } catch (error) {
      onShowToast(typeof error === "string" ? error : "Unable to open the instance folder.");
    }
  };

  const importWorld = async (archive: boolean) => {
    if (!isTauri()) {
      onShowToast("World import is available in the Fable desktop app.");
      return;
    }
    setWorldActionBusy(true);
    try {
      const selected = await open(archive
        ? { multiple: false, title: "Import Minecraft world archive", filters: [{ name: "ZIP archives", extensions: ["zip"] }] }
        : { multiple: false, directory: true, title: "Import Minecraft world folder" });
      if (!selected || Array.isArray(selected)) return;
      const worldName = await invoke<string>("import_instance_world", {
        instanceId: instance.id,
        source: selected,
        archive,
      });
      setWorldImportOpen(false);
      setWorldsRefreshKey((value) => value + 1);
      onShowToast(`World “${worldName}” imported.`);
    } catch (error) {
      onShowToast(typeof error === "string" ? error : "Unable to import the selected world.");
    } finally {
      setWorldActionBusy(false);
    }
  };

  const exportWorld = async (world: InstanceFileEntry) => {
    if (!isTauri()) {
      onShowToast("World export is available in the Fable desktop app.");
      return;
    }
    let destination: string | null;
    try {
      destination = await save({
        defaultPath: `${world.name.replace(/[<>:"/\\|?*]/g, "_")}.zip`,
        filters: [{ name: "ZIP archive", extensions: ["zip"] }],
      });
    } catch (error) {
      onShowToast(typeof error === "string" ? error : "Unable to open the world export dialog.");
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
      onShowToast(`World “${world.name}” downloaded.`);
    } catch (error) {
      onShowToast(typeof error === "string" ? error : "Unable to export this world.");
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
      onShowToast(`World “${worldRemovalTarget.name}” deleted.`);
    } catch (error) {
      onShowToast(typeof error === "string" ? error : "Unable to delete this world.");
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
      onShowToast("Local mod uploads are available in the Fable desktop app.");
      return;
    }
    setUploadingMods(true);
    try {
      const selected = await open({
        multiple: true,
        title: "Upload mod files",
        filters: [{ name: "Minecraft mod JARs", extensions: ["jar"] }],
      });
      const paths = typeof selected === "string" ? [selected] : selected ?? [];
      if (!paths.length) return;
      await onUploadMods(paths);
      setContentCategory("Mods");
      setContentRefreshKey((current) => current + 1);
    } catch (reason) {
      onShowToast(typeof reason === "string" ? reason : "Unable to upload selected mod files.");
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
      setLogsError(typeof reason === "string" ? reason : "Unable to refresh Minecraft logs.");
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
    if (unable) return "Some updates could not be checked.";
    if (updates) return `${updates} update${updates === 1 ? "" : "s"} available.`;
    if (incompatible) return `No compatible updates available for ${incompatible} item${incompatible === 1 ? "" : "s"}.`;
    return results.length ? "Everything is up to date." : "No supported Modrinth content to check.";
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
      setUpdateMessage(typeof reason === "string" ? `Unable to check for updates: ${reason}` : "Unable to check for updates. Check your connection and retry.");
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
    setFabricApiMessage("Checking for a compatible Fabric API release...");
    void onEnsureFabricApiRef.current(instance.id)
      .then((result) => {
        if (!active) return;
        setFabricApiMessage(result.alreadyInstalled ? "Fabric API is up to date." : "Fabric API was installed or updated.");
        setContentRefreshKey((current) => current + 1);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        autoCheckedFabricApiInstance.current = null;
        const message = typeof reason === "string" ? reason : "Check your connection and retry.";
        setFabricApiMessage(`Fabric API installation failed: ${message}`);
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
      setVersionsError(typeof reason === "string" ? reason : "Unable to load compatible versions.");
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
        setUpdateMessage(`${version.version} is already installed.`);
      } else {
        setContentUpdateChecks((current) => current.filter((item) => item.contentId !== record.id));
        setUpdateMessage(`Installed ${record.name} v${version.version}.`);
        onContentUpdated(instance.id, record.name, record.id, version.version);
      }
      setContentRefreshKey((current) => current + 1);
      setVersionSelectionTarget(null);
    } catch (reason) {
      onContentUpdateFailed(instance.id, record.name, record.id);
      setUpdateMessage(typeof reason === "string" ? `Update failed: ${reason}` : "Update failed. The installed version was preserved.");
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
        setUpdateMessage(`${check.currentVersion} is already current.`);
      } else {
        setContentUpdateChecks((current) => current.filter((item) => item.contentId !== check.contentId));
        setUpdateMessage(`Updated to v${updated?.version ?? check.latestVersion}.`);
        onContentUpdated(instance.id, updated?.name ?? check.projectId, check.contentId, updated?.version ?? check.latestVersion ?? "latest");
      }
    } catch (reason) {
      onContentUpdateFailed(instance.id, instance.installedContent.find((item) => item.id === check.contentId)?.name ?? check.projectId, check.contentId);
      setUpdateMessage(typeof reason === "string" ? `Update failed: ${reason}` : "Update failed. The installed version was preserved.");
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
          firstFailure ??= typeof reason === "string" ? reason : "Update failed.";
        }
      }
      setContentUpdateChecks([]);
      const counts = `${updatedCount} updated · ${currentCount} already current · ${failedCount} failed · ${skippedCount} skipped due to compatibility`;
      setUpdateMessage(firstFailure ? `${counts}. ${firstFailure}` : `${counts}.`);
      if (pending.length) onUpdatesCompleted(instance.id, updatedCount, failedCount);
    } catch (reason) {
      setUpdateMessage(typeof reason === "string" ? `Unable to check for updates: ${reason}` : "Unable to check for updates. Check your connection and retry.");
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
      setArchiveError(typeof error === "string" ? error : "Unable to duplicate this instance.");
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
      onShowToast("Archive export is available in the Fable desktop app.");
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
      setExportDialogError(typeof error === "string" ? error : "Unable to inspect instance files for export.");
    } finally {
      setExportTreeLoading(false);
    }
  };

  const chooseExportIcon = async () => {
    if (!isTauri()) {
      setExportDialogError("Choosing a custom pack icon is available in the Fable desktop app.");
      return;
    }
    setExportIconLoading(true);
    setExportDialogError(null);
    try {
      const selected = await open({
        multiple: false,
        title: "Choose pack icon",
        filters: [{ name: "Image files", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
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
      setExportDialogError(typeof error === "string" ? error : "Unable to use the selected pack icon.");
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
      setExportDialogError("Enter a valid version such as 1.0.0.");
      return;
    }
    if (exportSelectedPaths.size === 0) {
      setExportDialogError("Select at least one file or folder to export.");
      return;
    }
    setArchiveBusy(true);
    let destination: string | null;
    try {
      destination = await save({
        defaultPath: safePackFileName(exportPackName, exportPackVersion),
        filters: [{ name: "Fable Instance Archive", extensions: ["fablepack"] }],
      });
    } catch (error) {
      setExportDialogError(typeof error === "string" ? error : "Unable to open the export file dialog.");
      setArchiveBusy(false);
      return;
    }
    if (!destination) {
      setArchiveBusy(false);
      return;
    }
    setArchiveError(null);
    setExportDialogError(null);
    setExportProgress({ instanceId: instance.id, operation: "export", completed: 0, total: 0, currentFile: "Preparing archive" });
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
      onShowToast("Instance export completed.");
    } catch (error) {
      setArchiveError(typeof error === "string" ? error : "Unable to export this instance.");
      setExportDialogError(typeof error === "string" ? error : "Unable to export this instance.");
    } finally {
      stopListening();
      setArchiveBusy(false);
      setExportProgress(null);
    }
  };

  const removalRecords = contentRemovalTarget ?? [];
  const removalTitle = removalRecords.length === 1 ? removalRecords[0].name : `${removalRecords.length} content items`;
  const removalMessage = removalRecords.length === 1
    ? `${removalRecords[0].contentType === "world" ? "This permanently removes the world and its data. " : ""}Remove “${removalRecords[0].name}” from ${instance.name}? Only files tracked for this content in this instance will be removed.`
    : `Remove ${removalRecords.length} selected items from ${instance.name}? Only files tracked for these items in this instance will be removed.`;

  return (
    <PageContainer className="instance-detail-page">
      <nav className="instance-detail-breadcrumb" aria-label="Breadcrumb">
        <button type="button" onClick={onBack}><ArrowLeft size={14} />Library</button>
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
              <div className="instance-detail-title-line"><h2>{instance.name}</h2><button type="button" className="instance-detail-rename" aria-label={`Rename ${instance.name}`} title="Rename instance" onClick={onRename}><Pencil size={14} /></button></div>
              <div className="instance-detail-meta">
                <span><Tag size={12} />{formatLoader(instance.loader)} {displayedVersion}{instance.loaderVersion ? ` · ${instance.loaderVersion}` : ""}</span>
                <span><Box size={12} />{instance.status === "ready" ? "Installed" : instance.status.replace(/_/g, " ")}</span>
                <span><Clock3 size={12} />{formatLastPlayed(instance.lastPlayed)}</span>
              </div>
            </div>
          </div>
          <div className="instance-detail-actions">
            <Button type="button" variant="secondary" icon={<Terminal size={15} />} onClick={onOpenConsole}>Console</Button>
            <Button type="button" className="instance-detail-play" variant={running ? "danger" : "primary"} icon={running ? <Square size={15} /> : <Play size={15} />} onClick={running ? onStop : onLaunch} disabled={busy || (!running && (instance.status !== "ready" || managedVersionUnresolved))} isLoading={busy} aria-label={running ? "Stop instance" : managedVersionUnresolved ? "Waiting for version verification" : "Play instance"}>
              {running ? "Stop" : launchState === "launching" ? "Launching..." : launchState === "stopping" ? "Stopping..." : managedVersionUnresolved ? "Waiting for version" : instance.status === "ready" ? "Play" : "Install first"}
            </Button>
            <Button type="button" className="instance-detail-settings" variant="secondary" icon={<Settings size={15} />} onClick={onOpenSettings} aria-label="Instance settings" title="Settings" />
          </div>
        </header>
        {instance.versionPolicy !== "pinned" ? <div className="managed-version-banner" role={instance.versionUpdateError || !instance.versionResolved ? "status" : undefined}>
          <span>{instance.versionPolicy === "latest_release" ? "Following the latest stable release." : "Following the latest snapshot."}</span>
          {instance.versionUpdateError || !instance.versionResolved ? <span>{instance.versionUpdateError ?? "Waiting for official version verification."}</span> : null}
        </div> : null}
        <nav className="instance-detail-tabs" aria-label="Instance sections">
          {([
            { key: "Content", icon: <Box size={16} /> },
            { key: "Files", icon: <Files size={16} /> },
            { key: "Worlds", icon: <Globe2 size={16} /> },
            { key: "Logs", icon: <ScrollText size={16} /> },
            { key: "Share", icon: <Share2 size={16} /> },
          ] as const).map(({ key, icon }) => <button key={key} type="button" className={section === key ? "active" : ""} onClick={() => setSection(key)} aria-current={section === key ? "page" : undefined}>{icon}<span>{key}</span></button>)}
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

        {section === "Files" ? <section className="instance-files-section" aria-label="Instance files">
          <div className="instance-files-toolbar">
            <h3>Files</h3>
            <div className="instance-files-toolbar-actions">
              <label className="instance-files-search">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Filter files in this folder"
                  placeholder="Filter files in this folder"
                  value={fileSearch}
                  onChange={(event) => setFileSearch(event.target.value)}
                />
              </label>
              <Button type="button" variant="secondary" icon={<FolderOpen size={16} />} iconOnly aria-label="Open instance folder" title="Open instance folder" onClick={() => void openFolder()} />
              <Button type="button" variant="secondary" icon={<RefreshCw size={16} />} iconOnly aria-label="Refresh files" title="Refresh files" onClick={() => void loadFiles()} disabled={filesLoading} />
            </div>
          </div>
          {relativePath ? <button type="button" className="instance-file-parent" onClick={() => setRelativePath(parentPath)}><ArrowLeft size={14} />Parent folder</button> : null}
          {filesLoading ? <div className="instance-detail-state"><span className="instance-spin"><RefreshCw size={17} /></span>Loading files...</div> : null}
          {!filesLoading && filesError ? <div className="instance-detail-state is-error"><strong>Files unavailable</strong><span>{filesError}</span></div> : null}
          {!filesLoading && !filesError ? <>
            <div className="instance-files-table-wrap">
              <table className="instance-files-table">
                <thead><tr><th scope="col">Name</th><th scope="col">Size</th><th scope="col">Modified</th></tr></thead>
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
                  {displayedFiles.length === 0 ? <tr><td className="instance-files-empty" colSpan={3}>{files.length === 0 ? "This folder is empty." : "No files match your filter."}</td></tr> : null}
                </tbody>
              </table>
            </div>
            <footer className="instance-files-footer">
              {displayedFiles.length} {displayedFiles.length === 1 ? "item" : "items"}, {formatSize(displayedFilesSize)}
            </footer>
          </> : null}
        </section> : null}

        {section === "Worlds" ? <section className="instance-detail-subpage instance-worlds-section" aria-label="Instance worlds">
          <div className="instance-detail-subpage-heading">
            <div><h3>Worlds</h3><p>Saved worlds in this instance.</p></div>
            <div className="instance-worlds-heading-actions">
              <Button type="button" variant="secondary" icon={<Plus size={15} />} onClick={() => setWorldImportOpen(true)}>Add world</Button>
              <Button type="button" variant="secondary" onClick={() => onBrowseContent("Worlds")}>Browse worlds</Button>
            </div>
          </div>
          {worldsLoading ? <div className="instance-detail-state instance-worlds-state">Loading worlds...</div> : null}
          {!worldsLoading && worldsError ? <div className="instance-detail-state instance-worlds-state is-error"><strong>Unable to read worlds</strong><span>{worldsError}</span></div> : null}
          {!worldsLoading && !worldsError && worlds.length === 0 ? <div className="instance-detail-state instance-worlds-state"><Folder size={18} /><strong>No worlds found</strong><span>No saves are installed in this instance. Worlds remain separate from Modrinth content.</span></div> : null}
          {!worldsLoading && !worldsError && worlds.length ? <div className="instance-world-list">{worlds.map((world) => <div className="instance-world-row" key={world.path}>
            <span className="instance-world-name"><Folder size={16} aria-hidden="true" /><span>{world.name}</span></span>
            <small>{formatModifiedDate(world.modifiedAt)}</small>
            <span className="instance-world-actions">
              <Button type="button" variant="secondary" icon={<Download size={14} />} iconOnly aria-label={`Download ${world.name}`} title="Download world" onClick={() => void exportWorld(world)} disabled={worldActionBusy} />
              <Button type="button" variant="danger" icon={<Trash2 size={14} />} iconOnly aria-label={`Delete ${world.name}`} title="Delete world" onClick={() => setWorldRemovalTarget(world)} disabled={worldActionBusy} />
            </span>
          </div>)}</div> : null}
        </section> : null}

        {section === "Logs" ? <section className="instance-detail-subpage instance-logs-page" aria-label="Minecraft logs">
          <div className="instance-detail-subpage-heading"><div><h3>Minecraft logs</h3><p>Recent output for {instance.name}.</p></div><Button type="button" variant="secondary" icon={<RefreshCw size={15} />} onClick={() => void refreshLogs()} disabled={logsLoading}>{logsLoading ? "Refreshing..." : "Refresh"}</Button></div>
          {logsError ? <div className="instance-detail-state is-error">{logsError}</div> : null}
          {logsLoading && logs.length === 0 ? <div className="instance-detail-state">Loading logs...</div> : null}
          {!logsLoading && !logsError && logs.length === 0 ? <div className="instance-detail-state"><ScrollText size={20} /><strong>No logs yet</strong><span>Minecraft output will appear here after this instance starts.</span></div> : null}
          {logs.length ? <pre className="instance-log-output">{logs.slice(-500).join("\n")}</pre> : null}
        </section> : null}

        {section === "Share" ? <section className="instance-detail-subpage" aria-label="Instance sharing">
          <div className="instance-detail-subpage-heading"><div><h3>Share</h3><p>Sharing options for {instance.name}.</p></div></div>
          <div className="instance-detail-state"><Share2 size={20} /><strong>Sharing is not available yet</strong><span>Fable does not currently provide instance sharing.</span></div>
        </section> : null}
      </main>
      <aside className="instance-detail-sidebar" aria-label="Instance overview and actions">
        <section className="instance-overview-card">
          <h3>Instance overview</h3>
          <dl>
            <div><dt>Name</dt><dd><span title={instance.name}>{instance.name}</span><button type="button" aria-label={`Rename ${instance.name}`} title="Rename" onClick={onRename}><Pencil size={13} /></button></dd></div>
            <div><dt>Game version</dt><dd>{displayedVersion}</dd></div>
            <div><dt>Loader</dt><dd><span className="instance-overview-loader"><Box size={14} />{formatLoader(instance.loader)}{instance.loaderVersion ? ` ${instance.loaderVersion}` : ""}</span></dd></div>
            <div><dt>Game directory</dt><dd><span title={instance.gameDirectory}>{gameDirectoryName}</span><button type="button" aria-label="Open instance folder" title="Open folder" onClick={() => void openFolder()}><FolderOpen size={14} /></button></dd></div>
            <div><dt>Java</dt><dd>{instance.javaVersion ? `Java ${instance.javaVersion}` : "Java (Auto)"}</dd></div>
            <div><dt>Memory</dt><dd>{(instance.memoryMax / 1024).toFixed(instance.memoryMax % 1024 ? 1 : 0)} GB</dd></div>
          </dl>
        </section>
        <section className="instance-manage-card">
          <h3>Manage instance</h3>
          <button type="button" onClick={() => handleInstanceAction("duplicate")}><Copy size={16} />Duplicate instance</button>
          <button type="button" disabled={archiveBusy} onClick={() => void openExportDialog()}><Upload size={16} />Export instance</button>
          <button type="button" onClick={() => void openFolder()}><FolderOpen size={16} />Open folder</button>
          <button type="button" onClick={() => {
            if (!navigator.clipboard?.writeText) {
              onShowToast("Clipboard access is unavailable.");
              return;
            }
            void navigator.clipboard.writeText(instance.gameDirectory)
              .then(() => onShowToast("Instance path copied to clipboard."))
              .catch((error: unknown) => onShowToast(typeof error === "string" ? error : "Unable to copy the instance path."));
          }}><Copy size={16} />Copy path</button>
          <button type="button" className="danger" onClick={onDelete}><Trash2 size={16} />Delete instance</button>
          {exportProgress ? <p className="instance-manage-progress">{exportProgress.currentFile}</p> : null}
        </section>
      </aside>
      </div>
      <Modal isOpen={duplicateOpen} title="Duplicate Instance" onClose={() => { if (!archiveBusy) setDuplicateOpen(false); }}>
        <form className="instance-form" onSubmit={(event) => void submitDuplicate(event)}>
          <label><span>New instance name</span><input value={duplicateName} onChange={(event) => setDuplicateName(event.target.value)} maxLength={64} required autoFocus /></label>
          <label><span>Icon path or URL</span><input value={duplicateIcon} onChange={(event) => setDuplicateIcon(event.target.value)} maxLength={2048} placeholder="Keep original icon" /></label>
          <label className="snapshot-option"><input type="checkbox" checked={copyContent} onChange={(event) => setCopyContent(event.target.checked)} /><span>Copy installed content and configuration</span></label>
          <label className="snapshot-option"><input type="checkbox" checked={copyWorlds} onChange={(event) => setCopyWorlds(event.target.checked)} /><span>Copy worlds</span></label>
          <p className="instance-form-note">The duplicate gets a new ID and game directory. Minecraft runtime caches are not copied; install the new instance before playing.</p>
          {archiveError ? <p className="instance-form-error" role="alert">{archiveError}</p> : null}
          <div className="modal-actions"><Button type="button" variant="ghost" onClick={() => setDuplicateOpen(false)} disabled={archiveBusy}>Cancel</Button><Button type="submit" disabled={archiveBusy || !duplicateName.trim()}>{archiveBusy ? "Duplicating…" : "Duplicate"}</Button></div>
        </form>
      </Modal>
      <Modal
        isOpen={exportDialogOpen}
        title="Export instance"
        onClose={() => { if (!archiveBusy) setExportDialogOpen(false); }}
        className="export-instance-modal"
      >
        <form className="instance-export-form" onSubmit={(event) => void submitExport(event)}>
          <p className="instance-export-subtitle">Share this instance as a Fable Launcher pack file.</p>
          <div className="instance-export-identity">
            <button type="button" className="instance-export-icon-preview" onClick={() => void chooseExportIcon()} disabled={exportIconLoading || archiveBusy} aria-label="Choose pack icon" title="Choose pack icon">
              {exportIconLoading ? <span className="instance-spin"><RefreshCw size={18} /></span> : <InstanceIconImage icon={exportIconPreview ?? instance.icon} fallback={<Box size={32} />} />}
              <span className="instance-export-icon-overlay"><ImagePlus size={15} /></span>
            </button>
            <label className="instance-export-field">
              <span>Pack name</span>
              <input value={exportPackName} maxLength={64} onChange={(event) => { setExportPackName(event.target.value); setExportDialogError(null); }} disabled={archiveBusy} />
            </label>
            <label className="instance-export-field instance-export-version-field">
              <span>Version number</span>
              <input value={exportPackVersion} maxLength={64} onChange={(event) => { setExportPackVersion(event.target.value); setExportDialogError(null); }} disabled={archiveBusy} />
            </label>
          </div>
          <div className="instance-export-files-heading">
            <div><strong>Configure which files are included in this export</strong><span>Folder sizes are approximate before compression.</span></div>
            <div className="instance-export-estimate"><span>Estimated size</span><strong>{formatExportSize(exportEstimate)}</strong></div>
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
                aria-label="Include all exportable files"
              />Name</label>
              <span>Size</span>
            </div>
            {exportTreeLoading ? <div className="instance-export-tree-state"><span className="instance-spin"><RefreshCw size={16} /></span>Scanning instance files…</div> : null}
            {!exportTreeLoading && exportTree.length === 0 && !exportDialogError ? <div className="instance-export-tree-state">No exportable files were found.</div> : null}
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
            <Button type="button" variant="ghost" onClick={() => setExportDialogOpen(false)} disabled={archiveBusy}>Cancel</Button>
            <Button type="submit" icon={<Upload size={15} />} disabled={archiveBusy || exportTreeLoading || exportSelectedPaths.size === 0}>
              {archiveBusy ? "Exporting…" : "Export"}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal isOpen={exportProgress !== null} title="Exporting Instance" onClose={() => undefined}>
        {exportProgress ? <div className="instance-export-progress">
          <p>{exportProgress.currentFile}</p>
          <progress max={exportProgress.total || 1} value={exportProgress.completed} />
          <small>{exportProgress.total ? `${Math.round(exportProgress.completed / exportProgress.total * 100)}%` : "Preparing…"}</small>
          {archiveError ? <p className="instance-form-error" role="alert">{archiveError}</p> : null}
        </div> : null}
      </Modal>
      <Modal isOpen={contentRemovalTarget !== null} title={`Remove ${removalTitle || "Content"}`} onClose={() => { if (!modRemovalBusy) setContentRemovalTarget(null); }}>
        <p>{removalMessage}</p>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setContentRemovalTarget(null)} disabled={modRemovalBusy}>Cancel</Button>
          <Button type="button" variant="danger" onClick={() => void removeSelectedContent()} disabled={modRemovalBusy}>{modRemovalBusy ? "Removing…" : "Remove"}</Button>
        </div>
      </Modal>
      <Modal isOpen={worldImportOpen} title="Add a world" onClose={() => { if (!worldActionBusy) setWorldImportOpen(false); }}>
        <p>Import a Minecraft world folder or a ZIP archive containing one world.</p>
        <div className="modal-actions">
          <Button type="button" variant="secondary" onClick={() => void importWorld(false)} disabled={worldActionBusy}>{worldActionBusy ? "Importing…" : "Choose folder"}</Button>
          <Button type="button" variant="secondary" onClick={() => void importWorld(true)} disabled={worldActionBusy}>{worldActionBusy ? "Importing…" : "Choose ZIP"}</Button>
          <Button type="button" variant="ghost" onClick={() => setWorldImportOpen(false)} disabled={worldActionBusy}>Cancel</Button>
        </div>
      </Modal>
      <Modal isOpen={worldRemovalTarget !== null} title="Delete world" onClose={() => { if (!worldActionBusy) setWorldRemovalTarget(null); }}>
        <p>Delete “{worldRemovalTarget?.name}” and all of its saved data from this instance? This cannot be undone.</p>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setWorldRemovalTarget(null)} disabled={worldActionBusy}>Cancel</Button>
          <Button type="button" variant="danger" icon={<Trash2 size={15} />} onClick={() => void deleteWorld()} disabled={worldActionBusy}>{worldActionBusy ? "Deleting…" : "Delete world"}</Button>
        </div>
      </Modal>
      <Modal
        isOpen={versionSelectionTarget !== null}
        title={`Versions · ${versionSelectionTarget?.name ?? "Content"}`}
        onClose={() => { if (!updatingContentId) setVersionSelectionTarget(null); }}
      >
        {versionsLoading ? <div className="instance-detail-state">Loading compatible versions…</div> : null}
        {versionsError ? <p className="instance-form-error" role="alert">{versionsError}</p> : null}
        {!versionsLoading && !versionsError && compatibleVersions.length === 0 ? <p>No compatible versions are available for this instance.</p> : null}
        <div className="instance-compatible-version-list">
          {compatibleVersions.map((version) => {
            const isCurrent = version.versionId === versionSelectionTarget?.versionId;
            const releaseDate = version.publishedAt.slice(0, 10);
            return <div className="instance-compatible-version" key={version.versionId}>
              <div>
                <strong>{version.version}{isCurrent ? " · Current" : ""}</strong>
                <small>{version.versionType} · Minecraft {version.gameVersions.join(", ") || "—"} · {version.loaders.join(", ") || "—"} · {releaseDate || "date unavailable"}</small>
              </div>
              <Button
                type="button"
                variant={isCurrent ? "secondary" : "primary"}
                disabled={isCurrent || Boolean(updatingContentId)}
                isLoading={updatingContentId === versionSelectionTarget?.id && !isCurrent}
                onClick={() => void installSelectedVersion(version)}
              >{isCurrent ? "Installed" : "Install version"}</Button>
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

function formatLastPlayed(timestamp: number | null) {
  if (!timestamp) return "Never played";
  const elapsed = Math.max(0, Date.now() - timestamp * 1000);
  const days = Math.floor(elapsed / 86_400_000);
  if (days < 1) return "Last played today";
  if (days < 30) return `Last played ${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `Last played ${months}mo ago`;
  return `Last played ${Math.floor(months / 12)}y ago`;
}