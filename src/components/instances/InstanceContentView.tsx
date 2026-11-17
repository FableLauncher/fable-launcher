// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { ArrowDownUp, Check, ChevronDown, Download, Ellipsis, FileText, Filter, LoaderCircle, PackageOpen, RefreshCw, Search, Trash2, Upload } from "lucide-react";
import { Button } from "../ui/Button";
import { AnchoredPopover } from "../ui/AnchoredPopover";
import type { BrowseCategory, ContentUpdateCheck, InstalledContent, InstanceFileEntry } from "../../types/instance";

export type InstanceContentCategory = "Mods" | "Resource Packs" | "Shaders" | "Data Packs";
type FileContentCategory = InstanceContentCategory;

export interface InstanceContentRow {
  entry: InstanceFileEntry;
  category: FileContentCategory;
  record: InstalledContent | null;
  updateCheck?: ContentUpdateCheck;
  missingFile?: boolean;
}

interface InstanceContentViewProps {
  instanceId: string;
  minecraftVersion: string;
  loader: string;
  category: InstanceContentCategory;
  rows: InstanceContentRow[];
  loading: boolean;
  error: string | null;
  updateMessage: string | null;
  checkingUpdates: boolean;
  updatingAll: boolean;
  updatingContentId: string | null;
  canUpdateAll: boolean;
  minecraftRunning: boolean;
  onCategoryChange: (category: InstanceContentCategory) => void;
  onBrowseContent: (category: BrowseCategory) => void;
  onUploadFiles: () => void;
  onRefresh: () => void;
  onUpdateAll: () => void;
  onUpdateOne: (check: ContentUpdateCheck) => void;
  onChooseVersion: (record: InstalledContent) => void;
  onToggleEnabled: (record: InstalledContent) => void;
  onRemove: (record: InstalledContent) => void;
  onRemoveSelected: (records: InstalledContent[]) => void;
}

const categories: InstanceContentCategory[] = ["Mods", "Resource Packs", "Shaders", "Data Packs"];
const vanillaCategories: InstanceContentCategory[] = ["Resource Packs", "Shaders", "Data Packs"];
const browseCategories: Record<FileContentCategory, BrowseCategory> = {
  Mods: "Mods",
  "Resource Packs": "Resource Packs",
  Shaders: "Shaders",
  "Data Packs": "Data Packs",
};

export function InstanceContentView({
  instanceId,
  minecraftVersion,
  loader,
  category,
  rows,
  loading,
  error,
  updateMessage,
  checkingUpdates,
  updatingAll,
  updatingContentId,
  canUpdateAll,
  minecraftRunning,
  onCategoryChange,
  onBrowseContent,
  onUploadFiles,
  onRefresh,
  onUpdateAll,
  onUpdateOne,
  onChooseVersion,
  onToggleEnabled,
  onRemove,
  onRemoveSelected,
}: InstanceContentViewProps) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"name-asc" | "name-desc" | "newest">("name-asc");
  const [sortOpen, setSortOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [updatesOnly, setUpdatesOnly] = useState(false);
  const [enabledOnly, setEnabledOnly] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const sortButtonRef = useRef<HTMLButtonElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const availableCategories = loader.toLowerCase() === "vanilla" ? vanillaCategories : categories;

  useEffect(() => {
    setSearch("");
    setSelectedIds(new Set());
    setSortOpen(false);
    setFiltersOpen(false);
  }, [instanceId, category]);

  useEffect(() => {
    if (!availableCategories.includes(category)) {
      onCategoryChange(availableCategories[0]);
    }
  }, [availableCategories, category, onCategoryChange]);

  const query = search.trim().toLowerCase();
  const filteredRows = rows.filter((row) => {
    const record = row.record;
    const searchable = [record?.name, record?.author, record?.version, row.entry.name, row.entry.path]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (query && !searchable.includes(query)) return false;
    if (updatesOnly && row.updateCheck?.status !== "updateAvailable") return false;
    if (enabledOnly && (record?.contentType !== "mod" || record.enabled === false)) return false;
    return true;
  }).sort((left, right) => {
    if (sort === "newest") return (right.record?.installedAt ?? 0) - (left.record?.installedAt ?? 0);
    const comparison = (left.record?.name ?? left.entry.name).localeCompare(right.record?.name ?? right.entry.name, undefined, { sensitivity: "base" });
    return sort === "name-desc" ? -comparison : comparison;
  });

  const selectableIds = filteredRows.flatMap((row) => row.record ? [row.record.id] : []);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));
  const selectedRecords = [...new Map(rows.flatMap((row) => row.record && selectedIds.has(row.record.id) ? [[row.record.id, row.record] as const] : [])).values()];
  const busy = checkingUpdates || updatingAll || updatingContentId !== null;
  const sortOptions = [
    { value: "name-asc", label: "Name (A-Z)" },
    { value: "name-desc", label: "Name (Z-A)" },
    { value: "newest", label: "Recently installed" },
  ] as const;
  const selectedSortLabel = sortOptions.find((option) => option.value === sort)?.label ?? "Name (A-Z)";

  const toggleAll = (checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const id of selectableIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const titleForEmptyState = `No ${category.toLowerCase()} installed`;
  const descriptionForEmptyState = category === "Mods"
    ? `Add mods built for Minecraft ${minecraftVersion} and ${loader}.`
    : `${category} for Minecraft ${minecraftVersion} will appear here when installed.`;

  return (
    <section className="instance-content-workspace" aria-label="Installed content">
      <div className="instance-content-toolbar">
        <label className="instance-content-search">
          <Search size={17} aria-hidden="true" />
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search installed content..." aria-label="Search installed content" />
        </label>
        <Button type="button" variant="secondary" icon={<Upload size={15} />} onClick={onUploadFiles}>Upload files</Button>
        <Button type="button" className="instance-browse-content" icon={<PackageOpen size={15} />} onClick={() => onBrowseContent(browseCategories[category])}>Browse content</Button>
      </div>

      <div className="instance-content-controls">
        <div className="instance-content-sort-wrap">
          <button
            ref={sortButtonRef}
            type="button"
            className="instance-content-sort"
            aria-label={`Sort installed content: ${selectedSortLabel}`}
            aria-haspopup="menu"
            aria-expanded={sortOpen}
            onClick={() => setSortOpen((open) => !open)}
          >
            <ArrowDownUp size={15} aria-hidden="true" />
            <span className="instance-content-sort-label">{selectedSortLabel}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          <AnchoredPopover
            anchorRef={sortButtonRef}
            open={sortOpen}
            onClose={() => setSortOpen(false)}
            align="start"
            className="instance-content-sort-popover"
          >
            <div role="menu" aria-label="Sort installed content">
              {sortOptions.map((option) => <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={sort === option.value}
                className={`instance-content-sort-option${sort === option.value ? " selected" : ""}`}
                onClick={() => {
                  setSort(option.value);
                  setSortOpen(false);
                }}
              >
                <span>{option.label}</span>
                {sort === option.value ? <Check size={15} aria-hidden="true" /> : null}
              </button>)}
            </div>
          </AnchoredPopover>
        </div>
        <div className="instance-content-filter-wrap">
          <button ref={filterButtonRef} type="button" className={`instance-content-filter-button ${filtersOpen || updatesOnly || enabledOnly ? "active" : ""}`.trim()} aria-haspopup="dialog" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((open) => !open)}>
            <Filter size={14} aria-hidden="true" /> Filter{updatesOnly || enabledOnly ? <span className="instance-filter-count">{Number(updatesOnly) + Number(enabledOnly)}</span> : null}
          </button>
          <AnchoredPopover
            anchorRef={filterButtonRef}
            open={filtersOpen}
            onClose={() => setFiltersOpen(false)}
            align="start"
            className="instance-content-filter-popover"
          >
            <div className="instance-content-filter-options" role="dialog" aria-label="Content filters">
              <label><input type="checkbox" checked={updatesOnly} onChange={(event) => setUpdatesOnly(event.target.checked)} /> Updates available</label>
              <label><input type="checkbox" checked={enabledOnly} onChange={(event) => setEnabledOnly(event.target.checked)} /> Enabled mods</label>
            </div>
          </AnchoredPopover>
        </div>
        <div className="instance-content-types" role="group" aria-label="Installed content type">
          {availableCategories.map((item) => <button key={item} type="button" className={category === item ? "active" : ""} aria-pressed={category === item} onClick={() => onCategoryChange(item)}>{item}</button>)}
        </div>
        <div className="instance-content-control-spacer" />
        {selectedRecords.length ? <Button type="button" variant="danger" icon={<Trash2 size={14} />} onClick={() => onRemoveSelected(selectedRecords)}>Remove {selectedRecords.length} selected</Button> : null}
        <Button type="button" variant="primary" className="instance-update-all" icon={<Download size={15} />} disabled={busy || !canUpdateAll} onClick={onUpdateAll}>{updatingAll ? "Updating..." : "Update all"}</Button>
        <Button type="button" variant="ghost" icon={checkingUpdates ? <LoaderCircle className="instance-spin" size={15} /> : <RefreshCw size={15} />} disabled={busy} onClick={onRefresh}>Refresh</Button>
      </div>

      {updateMessage ? <p className={`instance-content-message ${updateMessage.toLowerCase().includes("failed") || updateMessage.toLowerCase().includes("unable") ? "error" : ""}`.trim()} role={updateMessage.toLowerCase().includes("failed") || updateMessage.toLowerCase().includes("unable") ? "alert" : "status"}>{updateMessage}</p> : null}

      <div className="instance-content-list">
        <div className="instance-content-list-header">
          <input type="checkbox" checked={allSelected} onChange={(event) => toggleAll(event.target.checked)} aria-label="Select all installed content" />
          <span>Project <small>{filteredRows.length}</small></span>
          <span>Version</span>
          <span>Actions</span>
        </div>
        <div className="instance-content-list-scroll">
          {loading ? <div className="instance-content-state"><LoaderCircle className="instance-spin" size={20} /><span>Loading installed content...</span></div> : null}
          {!loading && error ? <div className="instance-content-state is-error"><strong>Unable to load installed content</strong><span>{error}</span></div> : null}
          {!loading && !error && filteredRows.length === 0 ? <div className="instance-content-state">
            <PackageOpen size={22} aria-hidden="true" />
            <strong>{query || updatesOnly || enabledOnly ? "No matching content" : titleForEmptyState}</strong>
            <span>{query || updatesOnly || enabledOnly ? "Try a different search or filter." : descriptionForEmptyState}</span>
            {!query && !updatesOnly && !enabledOnly ? <Button type="button" variant="secondary" icon={<PackageOpen size={14} />} onClick={() => onBrowseContent(browseCategories[category])}>Browse content</Button> : null}
          </div> : null}
          {!loading && !error ? filteredRows.map((row) => <InstanceContentRow
            key={row.entry.path}
            row={row}
            selected={Boolean(row.record && selectedIds.has(row.record.id))}
            disabled={busy}
            minecraftRunning={minecraftRunning}
            onSelectedChange={(checked) => {
              const record = row.record;
              if (!record) return;
              setSelectedIds((current) => {
                const next = new Set(current);
                if (checked) next.add(record.id);
                else next.delete(record.id);
                return next;
              });
            }}
            onBrowse={() => onBrowseContent(browseCategories[row.category])}
            onChooseVersion={row.record?.provider === "modrinth" ? () => onChooseVersion(row.record!) : undefined}
            onUpdate={row.updateCheck?.status === "updateAvailable" ? () => onUpdateOne(row.updateCheck!) : undefined}
            version={row.record?.versionName || row.record?.version || "—"}
            updating={row.record?.id === updatingContentId}
            onToggle={row.record ? () => onToggleEnabled(row.record!) : undefined}
            onRemove={row.record ? () => onRemove(row.record!) : undefined}
          />) : null}
        </div>
      </div>
    </section>
  );
}

interface InstanceContentRowProps {
  row: InstanceContentRow;
  selected: boolean;
  disabled: boolean;
  minecraftRunning: boolean;
  onSelectedChange: (checked: boolean) => void;
  onBrowse: () => void;
  onChooseVersion?: () => void;
  onUpdate?: () => void;
  version: string;
  updating: boolean;
  onToggle?: () => void;
  onRemove?: () => void;
}

function InstanceContentRow({ row, selected, disabled, minecraftRunning, onSelectedChange, onBrowse, onChooseVersion, onUpdate, version, updating, onToggle, onRemove }: InstanceContentRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [iconFailed, setIconFailed] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const record = row.record;
  const metadata = record
    ? [record.author ?? (record.provider === "local" ? "Local file" : null), record.provider === "local" ? null : record.provider].filter(Boolean).join(" • ") || "Installed content"
    : "File present in this instance · provider metadata unavailable";
  const isMod = record?.contentType === "mod";
  const isEnabled = record?.enabled !== false;

  useEffect(() => setIconFailed(false), [record?.iconData, record?.iconUrl]);
  useEffect(() => {
    if (!menuOpen) return;
    const closeMenu = (event: KeyboardEvent) => { if (event.key === "Escape") setMenuOpen(false); };
    document.addEventListener("keydown", closeMenu);
    return () => document.removeEventListener("keydown", closeMenu);
  }, [menuOpen]);

  return (
    <div className={`instance-content-row ${selected ? "selected" : ""}`.trim()}>
      <input type="checkbox" checked={selected} disabled={!record} onChange={(event) => onSelectedChange(event.target.checked)} aria-label={`Select ${record?.name ?? row.entry.name}`} />
      <div className="instance-content-icon" aria-hidden="true">{(record?.provider === "modrinth" ? record.iconData : record?.iconUrl) && !iconFailed ? <img src={(record?.provider === "modrinth" ? record.iconData : record?.iconUrl) ?? undefined} alt="" onError={() => setIconFailed(true)} /> : <FileText size={17} />}</div>
      <span className="instance-content-project">
        <strong title={record?.name ?? row.entry.name}>{record?.name ?? row.entry.name}</strong>
        <small title={metadata}>{metadata}</small>
        {row.missingFile ? <small className="instance-content-update-muted">File missing · stale installed record</small> : null}
        {row.updateCheck?.status === "updateAvailable" ? <small className="instance-content-update-badge">Update available · {row.updateCheck.currentVersion} → {row.updateCheck.latestVersion}</small> : null}
        {row.updateCheck?.status === "upToDate" ? <small className="instance-content-update-muted">Up to date</small> : null}
        {row.updateCheck?.status === "unableToCheck" ? <small className="instance-content-update-muted">Update check unavailable</small> : null}
      </span>
      <span className="instance-content-version" title={version}>{version}</span>
      <div className="instance-content-row-actions">
        {updating ? <LoaderCircle className="instance-spin" size={17} aria-label="Updating" /> : onUpdate ? <button type="button" className="instance-content-update" aria-label={`Update ${record?.name ?? row.entry.name}`} title="Update" disabled={disabled} onClick={onUpdate}><Download size={16} /></button> : <span className="instance-content-action-spacer" />}
        {onToggle && isMod ? <button type="button" className={`instance-content-switch ${isEnabled ? "enabled" : ""}`.trim()} role="switch" aria-checked={isEnabled} aria-label={`${isEnabled ? "Disable" : "Enable"} ${record?.name ?? row.entry.name}`} disabled={disabled || minecraftRunning} onClick={onToggle}><span /></button> : <span className="instance-content-action-spacer" />}
        {onRemove ? <button type="button" className="instance-content-remove" aria-label={`Remove ${record?.name ?? row.entry.name}`} title="Remove" disabled={disabled} onClick={onRemove}><Trash2 size={16} /></button> : <span className="instance-content-action-spacer" />}
        {record ? <div className="instance-content-more-wrap">
          <button ref={menuButtonRef} type="button" className="instance-content-more" aria-label={`More actions for ${record.name}`} aria-haspopup="menu" aria-expanded={menuOpen} onClick={(event) => { event.stopPropagation(); setMenuOpen((open) => !open); }}><Ellipsis size={17} /></button>
          <AnchoredPopover anchorRef={menuButtonRef} open={menuOpen} onClose={() => setMenuOpen(false)} align="end" className="instance-content-context-popover">
            <div className="instance-content-row-menu" role="menu" aria-label={`${record.name} actions`} onClick={(event) => event.stopPropagation()}>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onBrowse(); }}>Browse compatible content</button>
              {onChooseVersion ? <button type="button" role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); onChooseVersion(); }}>Choose version…</button> : null}
              {onUpdate ? <button type="button" role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); onUpdate(); }}>Update</button> : null}
              {onToggle && isMod ? <button type="button" role="menuitem" disabled={disabled || minecraftRunning} onClick={() => { setMenuOpen(false); onToggle(); }}>{isEnabled ? "Disable" : "Enable"}</button> : null}
              {onRemove ? <button type="button" role="menuitem" className="danger" disabled={disabled} onClick={() => { setMenuOpen(false); onRemove(); }}>Remove</button> : null}
            </div>
          </AnchoredPopover>
        </div> : <span className="instance-content-action-spacer" />}
      </div>
    </div>
  );
}