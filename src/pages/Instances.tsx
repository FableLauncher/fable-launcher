// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { ArrowDownAZ, Check, ChevronDown, Filter, FolderInput, FolderPlus, Plus, Search, X } from "lucide-react";
import { useMemo, useRef, useState, type FormEvent } from "react";
import { InstanceBrowser } from "../components/instances/InstanceBrowser";
import { InstanceCard } from "../components/instances/InstanceCard";
import { LibraryGroupSection } from "../components/instances/LibraryGroupSection";
import { PageContainer } from "../components/layout/PageContainer";
import { AnchoredPopover } from "../components/ui/AnchoredPopover";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import {
  availableLibraryLoaders,
  availableLibraryVersions,
  EMPTY_LIBRARY_FILTERS,
  filterAndSortInstances,
  type LibraryFilters,
  type LibraryGroupSelection,
  type LibrarySortDirection,
  type LibrarySortField,
  type LibraryStatusFilter,
} from "../features/instances/library";
import type { InstanceAction } from "../components/instances/InstanceActionMenu";
import type { Instance, InstanceOrganization, LibraryGroup, MinecraftInstallProgress, MinecraftLaunchState } from "../types/instance";

const sortFields: { field: LibrarySortField; label: string }[] = [
  { field: "name", label: "Name" },
  { field: "lastPlayed", label: "Last played" },
  { field: "createdAt", label: "Date created" },
  { field: "minecraftVersion", label: "Minecraft version" },
  { field: "loader", label: "Loader" },
];

const directionLabels: Record<LibrarySortField, [string, string]> = {
  name: ["A-Z", "Z-A"],
  lastPlayed: ["Oldest", "Newest"],
  createdAt: ["Oldest", "Newest"],
  minecraftVersion: ["Oldest", "Newest"],
  loader: ["A-Z", "Z-A"],
};

function initialDirection(field: LibrarySortField): LibrarySortDirection {
  return ["lastPlayed", "createdAt", "minecraftVersion"].includes(field) ? "desc" : "asc";
}

interface InstancesProps {
  instances: Instance[];
  groups: LibraryGroup[];
  organization: Record<string, InstanceOrganization>;
  onSaveGroups: (groups: LibraryGroup[]) => Promise<void>;
  selectedInstanceId: string | null;
  launchStates: Record<string, MinecraftLaunchState>;
  installationProgress?: Record<string, MinecraftInstallProgress>;
  onSelectInstance: (instanceId: string) => void;
  onLaunch: (instanceId: string) => void;
  onStop: (instanceId: string) => void;
  isLoading: boolean;
  onCreate: () => void;
  onImport: (mode: "modpack" | "launcher") => void;
  onInstall: (instanceId: string) => void;
  onMore: (instanceId: string) => void;
  onInstanceAction: (instanceId: string, action: InstanceAction) => void;
  onGroupMembershipChange: (instanceId: string, groupId: string, included: boolean) => void;
}

export function Instances({ instances, groups, organization, onSaveGroups, selectedInstanceId, launchStates, installationProgress, onSelectInstance, onLaunch, onStop, isLoading, onCreate, onImport, onInstall, onMore, onInstanceAction, onGroupMembershipChange }: InstancesProps) {
  const [searchValue, setSearchValue] = useState("");
  const [groupSelection, setGroupSelection] = useState<LibraryGroupSelection>("all");
  const [sortField, setSortField] = useState<LibrarySortField>("name");
  const [sortDirection, setSortDirection] = useState<LibrarySortDirection>("asc");
  const [filters, setFilters] = useState<LibraryFilters>(EMPTY_LIBRARY_FILTERS);
  const [openPopover, setOpenPopover] = useState<"groups" | "sort" | "filters" | null>(null);
  const [groupDialog, setGroupDialog] = useState<{ id: string | null; name: string } | null>(null);
  const [groupError, setGroupError] = useState("");
  const [groupSaving, setGroupSaving] = useState(false);
  const groupButtonRef = useRef<HTMLButtonElement>(null);
  const sortButtonRef = useRef<HTMLButtonElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const availableLoaders = useMemo(() => availableLibraryLoaders(instances), [instances]);
  const availableVersions = useMemo(() => availableLibraryVersions(instances), [instances]);

  const filteredInstances = useMemo(() => {
    return filterAndSortInstances(instances, searchValue, groupSelection, filters, sortField, sortDirection, groups, organization);
  }, [filters, groupSelection, groups, instances, organization, searchValue, sortDirection, sortField]);
  const validGroupIds = useMemo(() => new Set(groups.map((group) => group.id)), [groups]);

  const activeFilterCount = Number(Boolean(filters.loader)) + Number(Boolean(filters.minecraftVersion)) + Number(Boolean(filters.status));
  const sortLabel = sortFields.find(({ field }) => field === sortField)?.label ?? "Name";
  const directionLabel = directionLabels[sortField][sortDirection === "asc" ? 0 : 1];
  const selectedGroupLabel = groupSelection === "all" ? "All"
    : groupSelection === "no-group" ? "Ungrouped"
      : groups.find((group) => group.id === groupSelection)?.name ?? "All";
  const hasCriteria = Boolean(searchValue.trim()) || groupSelection !== "all" || activeFilterCount > 0;
  const emptyGroup = groupSelection !== "all" && !searchValue.trim() && activeFilterCount === 0;

  const clearFilters = () => {
    setSearchValue("");
    setGroupSelection("all");
    setFilters(EMPTY_LIBRARY_FILTERS);
  };

  const openGroupDialog = (group?: LibraryGroup) => {
    setGroupError("");
    setGroupDialog({ id: group?.id ?? null, name: group?.name ?? "" });
    setOpenPopover(null);
  };

  const saveGroup = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = groupDialog?.name.trim() ?? "";
    if (!name) {
      setGroupError("Enter a group name.");
      return;
    }
    if (name.length > 40) {
      setGroupError("Group names can be up to 40 characters.");
      return;
    }
    if (name.toLocaleLowerCase() === "ungrouped") {
      setGroupError("Ungrouped is reserved for instances without a group.");
      return;
    }
    if (groups.some((group) => group.id !== groupDialog?.id && group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      setGroupError("A group with that name already exists.");
      return;
    }
    const nextGroups = groupDialog?.id
      ? groups.map((group) => group.id === groupDialog.id ? { ...group, name } : group)
      : [...groups, { id: crypto.randomUUID(), name }];
    setGroupSaving(true);
    try {
      await onSaveGroups(nextGroups);
      setGroupDialog(null);
    } catch (error) {
      setGroupError(typeof error === "string" ? error : "Unable to save this group.");
    } finally {
      setGroupSaving(false);
    }
  };

  const removeGroup = async (group: LibraryGroup) => {
    try {
      await onSaveGroups(groups.filter((item) => item.id !== group.id));
      if (groupSelection === group.id) setGroupSelection("all");
    } catch (error) {
      setGroupError(typeof error === "string" ? error : "Unable to delete this group.");
    }
  };

  const moveGroup = async (groupIndex: number, direction: -1 | 1) => {
    const targetIndex = groupIndex + direction;
    if (targetIndex < 0 || targetIndex >= groups.length) return;
    const nextGroups = [...groups];
    [nextGroups[groupIndex], nextGroups[targetIndex]] = [nextGroups[targetIndex], nextGroups[groupIndex]];
    try {
      await onSaveGroups(nextGroups);
    } catch (error) {
      setGroupError(typeof error === "string" ? error : "Unable to reorder groups.");
    }
  };

  const belongsToGroup = (instance: Instance, groupId: string) => {
    const metadata = organization[instance.id];
    const memberships = metadata?.groupIds ?? (metadata?.groupId ? [metadata.groupId] : []);
    return memberships.some((id) => validGroupIds.has(id) && id === groupId);
  };

  const renderInstanceCard = (instance: Instance) => (
    <InstanceCard
      key={instance.id}
      instance={instance}
      isSelected={instance.id === selectedInstanceId}
      launchState={launchStates[instance.id]}
      installationProgress={installationProgress?.[instance.id]}
      onSelect={onSelectInstance}
      onPlay={onLaunch}
      onStop={onStop}
      onInstall={onInstall}
      onMore={onMore}
      onInstanceAction={onInstanceAction}
      onOpenDetails={onMore}
      libraryTile
      organization={organization[instance.id]}
      groups={groups}
      onGroupMembershipChange={onGroupMembershipChange}
    />
  );

  const selectSortField = (field: LibrarySortField) => {
    setSortField(field);
    setSortDirection(initialDirection(field));
  };

  const filterByLoader = (loader: Instance["loader"]) => setFilters((current) => ({ ...current, loader: current.loader === loader ? null : loader }));
  const filterByVersion = (minecraftVersion: string) => setFilters((current) => ({ ...current, minecraftVersion: current.minecraftVersion === minecraftVersion ? null : minecraftVersion }));
  const filterByStatus = (status: LibraryStatusFilter) => setFilters((current) => ({ ...current, status: current.status === status ? null : status }));

  const emptyState = emptyGroup ? (
    <div className="empty-state library-filter-empty"><h4>No instances in this group</h4><p>Move an instance here from its instance menu.</p></div>
  ) : hasCriteria ? (
    <div className="empty-state library-filter-empty"><h4>No instances found</h4><p>No instances match your current search and filters.</p><Button type="button" variant="secondary" onClick={clearFilters}>Clear filters</Button></div>
  ) : undefined;

  return (
    <PageContainer className="library-page">
      <h1 className="library-title">Library</h1>
      <div className="library-toolbar-primary">
        <label className="library-search" aria-label="Search instances">
          <Search size={19} aria-hidden="true" />
          <input type="search" value={searchValue} onChange={(event) => setSearchValue(event.target.value)} placeholder="Search" />
        </label>
        <div className="library-primary-actions">
          <Button type="button" variant="secondary" className="library-control" icon={<FolderPlus size={18} />} onClick={() => openGroupDialog()}>New group</Button>
          <Button type="button" variant="primary" className="library-create" icon={<Plus size={18} />} onClick={onCreate}>Create Instance</Button>
        </div>
      </div>
      <div className="library-toolbar-secondary">
        <button ref={sortButtonRef} type="button" className="library-control" aria-haspopup="menu" aria-expanded={openPopover === "sort"} onClick={() => setOpenPopover((current) => current === "sort" ? null : "sort")}>
          <ArrowDownAZ size={17} aria-hidden="true" />{sortLabel} · {directionLabel}<ChevronDown size={15} />
        </button>
        <AnchoredPopover anchorRef={sortButtonRef} open={openPopover === "sort"} onClose={() => setOpenPopover(null)} className="library-sort-popover">
          <div className="library-popover-heading">Sort by</div>
          <div role="menu" aria-label="Sort instances">
            {sortFields.map(({ field, label }) => <button key={field} type="button" role="menuitemradio" aria-checked={sortField === field} className={`library-popover-option ${sortField === field ? "selected" : ""}`.trim()} onClick={() => selectSortField(field)}>
              <span>{label}</span>
              {sortField === field ? <Check size={16} aria-hidden="true" /> : null}
            </button>)}
          </div>
          <div className="library-popover-divider" />
          <div className="library-direction-control" role="group" aria-label={`${sortLabel} sort direction`}>
            {directionLabels[sortField].map((label, index) => {
              const value: LibrarySortDirection = index === 0 ? "asc" : "desc";
              return <button key={value} type="button" aria-pressed={sortDirection === value} className={sortDirection === value ? "active" : ""} onClick={() => setSortDirection(value)}>{label}</button>;
            })}
          </div>
        </AnchoredPopover>
        <button ref={groupButtonRef} type="button" className="library-control" aria-haspopup="menu" aria-expanded={openPopover === "groups"} onClick={() => setOpenPopover((current) => current === "groups" ? null : "groups")}>
          <FolderPlus size={16} aria-hidden="true" />{selectedGroupLabel}<ChevronDown size={15} />
        </button>
        <AnchoredPopover anchorRef={groupButtonRef} open={openPopover === "groups"} onClose={() => setOpenPopover(null)} className="library-groups-popover">
          <div className="library-popover-heading">Show instances</div>
          <button type="button" role="menuitemradio" aria-checked={groupSelection === "all"} className={`library-popover-option ${groupSelection === "all" ? "selected" : ""}`.trim()} onClick={() => { setGroupSelection("all"); setOpenPopover(null); }}><span>All</span>{groupSelection === "all" ? <Check size={16} /> : null}</button>
          <button type="button" role="menuitemradio" aria-checked={groupSelection === "no-group"} className={`library-popover-option ${groupSelection === "no-group" ? "selected" : ""}`.trim()} onClick={() => { setGroupSelection("no-group"); setOpenPopover(null); }}><span>Ungrouped</span>{groupSelection === "no-group" ? <Check size={16} /> : null}</button>
          {groups.length ? <>
            <div className="library-popover-divider" />
            <div className="library-popover-heading">Groups</div>
            {groups.map((group) => <button key={group.id} type="button" role="menuitemradio" aria-checked={groupSelection === group.id} className={`library-popover-option ${groupSelection === group.id ? "selected" : ""}`.trim()} onClick={() => { setGroupSelection(group.id); setOpenPopover(null); }}><span>{group.name}</span>{groupSelection === group.id ? <Check size={16} /> : null}</button>)}
          </> : null}
          {groupError ? <p className="library-popover-error" role="alert">{groupError}</p> : null}
          <div className="library-popover-divider" />
          <button type="button" className="library-popover-option library-create-group-option" onClick={() => openGroupDialog()}><Plus size={16} />New group</button>
        </AnchoredPopover>
        <span className="library-toolbar-divider" aria-hidden="true" />
        <button
          ref={filterButtonRef}
          type="button"
          className={`library-icon-control library-filter-trigger ${openPopover === "filters" || activeFilterCount ? "active" : ""}`.trim()}
          aria-label={activeFilterCount ? `Filter, ${activeFilterCount} active` : "Filter"}
          title="Filter"
          aria-haspopup="menu"
          aria-expanded={openPopover === "filters"}
          onClick={() => setOpenPopover((current) => current === "filters" ? null : "filters")}
        >
          <Filter size={17} />
          {activeFilterCount ? <span className="library-filter-count">{activeFilterCount}</span> : null}
        </button>
        <AnchoredPopover anchorRef={filterButtonRef} open={openPopover === "filters"} onClose={() => setOpenPopover(null)} className="library-filter-popover">
          <div className="library-popover-heading">Loader</div>
          {availableLoaders.length ? availableLoaders.map((loader) => <button key={loader} type="button" role="menuitemcheckbox" aria-checked={filters.loader === loader} className="library-filter-option" onClick={() => filterByLoader(loader)}><span className={`library-check ${filters.loader === loader ? "checked" : ""}`}>{filters.loader === loader ? <Check size={12} /> : null}</span>{loader}</button>) : <p className="library-popover-note">No loaders available</p>}
          <div className="library-popover-divider" />
          <div className="library-popover-heading">Minecraft version</div>
          <div className="library-filter-values">{availableVersions.map((version) => <button key={version} type="button" role="menuitemcheckbox" aria-checked={filters.minecraftVersion === version} className="library-filter-option" onClick={() => filterByVersion(version)}><span className={`library-check ${filters.minecraftVersion === version ? "checked" : ""}`}>{filters.minecraftVersion === version ? <Check size={12} /> : null}</span>{version}</button>)}</div>
          <div className="library-popover-divider" />
          <div className="library-popover-heading">Status</div>
          {(["installed", "not-installed"] as LibraryStatusFilter[]).map((status) => <button key={status} type="button" role="menuitemcheckbox" aria-checked={filters.status === status} className="library-filter-option" onClick={() => filterByStatus(status)}><span className={`library-check ${filters.status === status ? "checked" : ""}`}>{filters.status === status ? <Check size={12} /> : null}</span>{status === "installed" ? "Installed" : "Not installed"}</button>)}
        </AnchoredPopover>
        <span className="library-toolbar-spacer" />
        <button
          type="button"
          className="library-control library-import"
          onClick={() => onImport("modpack")}
        >
          <FolderInput size={17} />Import
        </button>
      </div>

      {activeFilterCount ? <div className="library-active-filters" aria-label="Active filters">
        {filters.loader ? <button type="button" className="library-filter-chip" onClick={() => setFilters((current) => ({ ...current, loader: null }))}>{filters.loader}<X size={13} aria-hidden="true" /></button> : null}
        {filters.minecraftVersion ? <button type="button" className="library-filter-chip" onClick={() => setFilters((current) => ({ ...current, minecraftVersion: null }))}>{filters.minecraftVersion}<X size={13} aria-hidden="true" /></button> : null}
        {filters.status ? <button type="button" className="library-filter-chip" onClick={() => setFilters((current) => ({ ...current, status: null }))}>{filters.status === "installed" ? "Installed" : "Not installed"}<X size={13} aria-hidden="true" /></button> : null}
        {activeFilterCount > 1 ? <button type="button" className="library-clear-filters" onClick={() => setFilters(EMPTY_LIBRARY_FILTERS)}>Clear all</button> : null}
      </div> : null}

      {isLoading ? <div className="empty-state"><h4>Loading instances...</h4></div> : null}
      {!isLoading && instances.length === 0 && groups.length === 0 ? <InstanceBrowser
        instances={[]}
        selectedInstanceId={selectedInstanceId}
        launchStates={launchStates}
        installationProgress={installationProgress}
        onSelectInstance={onSelectInstance}
        isLoading={false}
        view="grid"
        onViewChange={() => undefined}
        onSearch={setSearchValue}
        searchValue={searchValue}
        onCreate={onCreate}
        onPlay={onLaunch}
        onStop={onStop}
        onInstall={onInstall}
        onMore={onMore}
        onOpenDetails={onMore}
        onInstanceAction={onInstanceAction}
        organization={organization}
        showHeaderActions={false}
        libraryLayout
        showCreateCard={false}
      /> : null}
      {!isLoading && instances.length > 0 && filteredInstances.length === 0 ? emptyState : null}
      {!isLoading && (instances.length > 0 || groups.length > 0) ? <div className="library-group-sections">
        {groups.map((group, index) => {
          if (groupSelection !== "all" && groupSelection !== group.id) return null;
          const members = filteredInstances.filter((instance) => belongsToGroup(instance, group.id));
          return <LibraryGroupSection
            key={group.id}
            group={group}
            count={members.length}
            allInstances={instances}
            organization={organization}
            canMoveUp={index > 0}
            canMoveDown={index < groups.length - 1}
            onMove={(direction) => void moveGroup(index, direction)}
            onRename={() => openGroupDialog(group)}
            onDelete={() => void removeGroup(group)}
            onMembershipChange={onGroupMembershipChange}
          >
            <div className="library-instance-grid">{members.map(renderInstanceCard)}</div>
          </LibraryGroupSection>;
        })}
        {(groupSelection === "all" || groupSelection === "no-group") ? (() => {
          const ungrouped = filteredInstances.filter((instance) => {
            const metadata = organization[instance.id];
            const membershipIds = metadata?.groupIds ?? (metadata?.groupId ? [metadata.groupId] : []);
            return !membershipIds.some((id) => validGroupIds.has(id));
          });
          return <LibraryGroupSection
            key="system-ungrouped"
            group={null}
            count={ungrouped.length}
            allInstances={instances}
            organization={organization}
          >
            <div className="library-instance-grid">{ungrouped.map(renderInstanceCard)}</div>
          </LibraryGroupSection>;
        })() : null}
      </div> : null}

      <Modal isOpen={groupDialog !== null} title={groupDialog?.id ? "Rename group" : "Create group"} onClose={() => { if (!groupSaving) setGroupDialog(null); }}>
        <form className="instance-form library-group-form" onSubmit={(event) => void saveGroup(event)}>
          <label><span>Group name</span><input autoFocus maxLength={40} value={groupDialog?.name ?? ""} onChange={(event) => setGroupDialog((current) => current ? { ...current, name: event.target.value } : current)} /></label>
          {groupError ? <p className="instance-form-error" role="alert">{groupError}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setGroupDialog(null)} disabled={groupSaving}>Cancel</Button>
            <Button type="submit" disabled={groupSaving}>{groupSaving ? "Saving..." : groupDialog?.id ? "Save" : "Create"}</Button>
          </div>
        </form>
      </Modal>
    </PageContainer>
  );
}
