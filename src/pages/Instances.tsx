// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { ArrowDownAZ, Check, ChevronDown, Filter, FolderInput, FolderPlus, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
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

const sortFields: { field: LibrarySortField; labelKey: string }[] = [
  { field: "name", labelKey: "library.sort.name" },
  { field: "lastPlayed", labelKey: "library.sort.lastPlayed" },
  { field: "createdAt", labelKey: "library.sort.dateCreated" },
  { field: "minecraftVersion", labelKey: "library.sort.minecraftVersion" },
  { field: "loader", labelKey: "library.sort.loader" },
];

const directionKeys: Record<LibrarySortField, [string, string]> = {
  name: ["library.direction.alphaAsc", "library.direction.alphaDesc"],
  lastPlayed: ["library.direction.oldest", "library.direction.newest"],
  createdAt: ["library.direction.oldest", "library.direction.newest"],
  minecraftVersion: ["library.direction.oldest", "library.direction.newest"],
  loader: ["library.direction.alphaAsc", "library.direction.alphaDesc"],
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
  gameStateReady: boolean;
  installationProgress?: Record<string, MinecraftInstallProgress>;
  onSelectInstance: (instanceId: string) => void;
  onLaunch: (instanceId: string) => void;
  onStop: (instanceId: string) => void;
  isLoading: boolean;
  onCreate: () => void;
  onImport: () => void;
  onInstall: (instanceId: string) => void;
  onMore: (instanceId: string) => void;
  onInstanceAction: (instanceId: string, action: InstanceAction) => void;
  onGroupMembershipChange: (instanceId: string, groupId: string, included: boolean) => void;
  initialSessionState?: InstancesSessionState;
  onSessionStateChange?: (state: InstancesSessionState) => void;
}

export interface InstancesSessionState {
  searchValue: string;
  groupSelection: LibraryGroupSelection;
  sortField: LibrarySortField;
  sortDirection: LibrarySortDirection;
  filters: LibraryFilters;
  canHibernate: boolean;
}

export function Instances({ instances, groups, organization, onSaveGroups, selectedInstanceId, launchStates, gameStateReady, installationProgress, onSelectInstance, onLaunch, onStop, isLoading, onCreate, onImport, onInstall, onMore, onInstanceAction, onGroupMembershipChange, initialSessionState, onSessionStateChange }: InstancesProps) {
  const { t } = useTranslation("instances");
  const [searchValue, setSearchValue] = useState(initialSessionState?.searchValue ?? "");
  const [groupSelection, setGroupSelection] = useState<LibraryGroupSelection>(initialSessionState?.groupSelection ?? "all");
  const [sortField, setSortField] = useState<LibrarySortField>(initialSessionState?.sortField ?? "name");
  const [sortDirection, setSortDirection] = useState<LibrarySortDirection>(initialSessionState?.sortDirection ?? "asc");
  const [filters, setFilters] = useState<LibraryFilters>(initialSessionState?.filters ?? EMPTY_LIBRARY_FILTERS);
  const [openPopover, setOpenPopover] = useState<"groups" | "sort" | "filters" | null>(null);
  const [groupDialog, setGroupDialog] = useState<{ id: string | null; name: string } | null>(null);
  const [groupError, setGroupError] = useState("");
  const [groupSaving, setGroupSaving] = useState(false);
  const groupButtonRef = useRef<HTMLButtonElement>(null);
  const sortButtonRef = useRef<HTMLButtonElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const availableLoaders = useMemo(() => availableLibraryLoaders(instances), [instances]);
  const availableVersions = useMemo(() => availableLibraryVersions(instances), [instances]);

  useEffect(() => {
    onSessionStateChange?.({
      searchValue,
      groupSelection,
      sortField,
      sortDirection,
      filters,
      canHibernate: groupDialog === null && !groupSaving && openPopover === null,
    });
  }, [filters, groupDialog, groupSaving, groupSelection, onSessionStateChange, openPopover, searchValue, sortDirection, sortField]);

  const filteredInstances = useMemo(() => {
    return filterAndSortInstances(instances, searchValue, groupSelection, filters, sortField, sortDirection, groups, organization);
  }, [filters, groupSelection, groups, instances, organization, searchValue, sortDirection, sortField]);
  const validGroupIds = useMemo(() => new Set(groups.map((group) => group.id)), [groups]);

  const activeFilterCount = Number(Boolean(filters.loader)) + Number(Boolean(filters.minecraftVersion)) + Number(Boolean(filters.status));
  const sortLabel = t(sortFields.find(({ field }) => field === sortField)?.labelKey ?? "library.sort.name");
  const directionLabel = t(directionKeys[sortField][sortDirection === "asc" ? 0 : 1]);
  const selectedGroupLabel = groupSelection === "all" ? t("library.all")
    : groupSelection === "no-group" ? t("library.ungrouped")
      : groups.find((group) => group.id === groupSelection)?.name ?? t("library.all");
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
      setGroupError("library.errors.groupNameRequired");
      return;
    }
    if (name.length > 40) {
      setGroupError("library.errors.groupNameTooLong");
      return;
    }
    if (name.toLocaleLowerCase() === "ungrouped") {
      setGroupError("library.errors.ungroupedReserved");
      return;
    }
    if (groups.some((group) => group.id !== groupDialog?.id && group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      setGroupError("library.errors.groupNameTaken");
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
      console.error("Unable to save library group.", error);
      setGroupError("library.errors.saveFailed");
    } finally {
      setGroupSaving(false);
    }
  };

  const removeGroup = async (group: LibraryGroup) => {
    try {
      await onSaveGroups(groups.filter((item) => item.id !== group.id));
      if (groupSelection === group.id) setGroupSelection("all");
    } catch (error) {
      console.error("Unable to delete library group.", error);
      setGroupError("library.errors.deleteFailed");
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
      console.error("Unable to reorder library groups.", error);
      setGroupError("library.errors.reorderFailed");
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
      gameStateReady={gameStateReady}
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
    <div className="empty-state library-filter-empty"><h4>{t("library.empty.groupTitle")}</h4><p>{t("library.empty.groupMessage")}</p></div>
  ) : hasCriteria ? (
    <div className="empty-state library-filter-empty"><h4>{t("library.empty.searchTitle")}</h4><p>{t("library.empty.searchMessage")}</p><Button type="button" variant="secondary" onClick={clearFilters}>{t("library.clearFilters")}</Button></div>
  ) : undefined;

  return (
    <PageContainer className="library-page">
      <h1 className="library-title">{t("library.title")}</h1>
      <div className="library-toolbar-primary">
        <label className="library-search" aria-label={t("library.search")}>
          <Search size={19} aria-hidden="true" />
          <input type="search" value={searchValue} onChange={(event) => setSearchValue(event.target.value)} placeholder={t("library.searchPlaceholder")} />
        </label>
        <div className="library-primary-actions">
          <Button type="button" variant="secondary" className="library-control" icon={<FolderPlus size={18} />} onClick={() => openGroupDialog()}>{t("library.newGroup")}</Button>
          <Button type="button" variant="primary" className="library-create" icon={<Plus size={18} />} onClick={onCreate}>{t("library.createInstance")}</Button>
        </div>
      </div>
      <div className="library-toolbar-secondary">
        <button ref={sortButtonRef} type="button" className="library-control" aria-haspopup="menu" aria-expanded={openPopover === "sort"} onClick={() => setOpenPopover((current) => current === "sort" ? null : "sort")}>
          <ArrowDownAZ size={17} aria-hidden="true" />{sortLabel} · {directionLabel}<ChevronDown size={15} />
        </button>
        <AnchoredPopover anchorRef={sortButtonRef} open={openPopover === "sort"} onClose={() => setOpenPopover(null)} className="library-sort-popover">
          <div className="library-popover-heading">{t("library.sortBy")}</div>
          <div role="menu" aria-label={t("library.sortInstances")}>
            {sortFields.map(({ field, labelKey }) => <button key={field} type="button" role="menuitemradio" aria-checked={sortField === field} className={`library-popover-option ${sortField === field ? "selected" : ""}`.trim()} onClick={() => selectSortField(field)}>
              <span>{t(labelKey)}</span>
              {sortField === field ? <Check size={16} aria-hidden="true" /> : null}
            </button>)}
          </div>
          <div className="library-popover-divider" />
          <div className="library-direction-control" role="group" aria-label={t("library.sortDirection", { sort: sortLabel })}>
            {directionKeys[sortField].map((key, index) => {
              const value: LibrarySortDirection = index === 0 ? "asc" : "desc";
              return <button key={value} type="button" aria-pressed={sortDirection === value} className={sortDirection === value ? "active" : ""} onClick={() => setSortDirection(value)}>{t(key)}</button>;
            })}
          </div>
        </AnchoredPopover>
        <button ref={groupButtonRef} type="button" className="library-control" aria-haspopup="menu" aria-expanded={openPopover === "groups"} onClick={() => setOpenPopover((current) => current === "groups" ? null : "groups")}>
          <FolderPlus size={16} aria-hidden="true" />{selectedGroupLabel}<ChevronDown size={15} />
        </button>
        <AnchoredPopover anchorRef={groupButtonRef} open={openPopover === "groups"} onClose={() => setOpenPopover(null)} className="library-groups-popover">
          <div className="library-popover-heading">{t("library.showInstances")}</div>
          <button type="button" role="menuitemradio" aria-checked={groupSelection === "all"} className={`library-popover-option ${groupSelection === "all" ? "selected" : ""}`.trim()} onClick={() => { setGroupSelection("all"); setOpenPopover(null); }}><span>{t("library.all")}</span>{groupSelection === "all" ? <Check size={16} /> : null}</button>
          <button type="button" role="menuitemradio" aria-checked={groupSelection === "no-group"} className={`library-popover-option ${groupSelection === "no-group" ? "selected" : ""}`.trim()} onClick={() => { setGroupSelection("no-group"); setOpenPopover(null); }}><span>{t("library.ungrouped")}</span>{groupSelection === "no-group" ? <Check size={16} /> : null}</button>
          {groups.length ? <>
            <div className="library-popover-divider" />
            <div className="library-popover-heading">{t("library.groups")}</div>
            {groups.map((group) => <button key={group.id} type="button" role="menuitemradio" aria-checked={groupSelection === group.id} className={`library-popover-option ${groupSelection === group.id ? "selected" : ""}`.trim()} onClick={() => { setGroupSelection(group.id); setOpenPopover(null); }}><span>{group.name}</span>{groupSelection === group.id ? <Check size={16} /> : null}</button>)}
          </> : null}
          {groupError ? <p className="library-popover-error" role="alert">{t(groupError)}</p> : null}
          <div className="library-popover-divider" />
          <button type="button" className="library-popover-option library-create-group-option" onClick={() => openGroupDialog()}><Plus size={16} />{t("library.newGroup")}</button>
        </AnchoredPopover>
        <span className="library-toolbar-divider" aria-hidden="true" />
        <button
          ref={filterButtonRef}
          type="button"
          className={`library-icon-control library-filter-trigger ${openPopover === "filters" || activeFilterCount ? "active" : ""}`.trim()}
          aria-label={activeFilterCount ? t("library.filterActive", { count: activeFilterCount }) : t("library.filter")}
          title={t("library.filter")}
          aria-haspopup="menu"
          aria-expanded={openPopover === "filters"}
          onClick={() => setOpenPopover((current) => current === "filters" ? null : "filters")}
        >
          <Filter size={17} />
          {activeFilterCount ? <span className="library-filter-count">{activeFilterCount}</span> : null}
        </button>
        <AnchoredPopover anchorRef={filterButtonRef} open={openPopover === "filters"} onClose={() => setOpenPopover(null)} className="library-filter-popover">
          <div className="library-popover-heading">{t("library.loader")}</div>
          {availableLoaders.length ? availableLoaders.map((loader) => <button key={loader} type="button" role="menuitemcheckbox" aria-checked={filters.loader === loader} className="library-filter-option" onClick={() => filterByLoader(loader)}><span className={`library-check ${filters.loader === loader ? "checked" : ""}`}>{filters.loader === loader ? <Check size={12} /> : null}</span>{loader}</button>) : <p className="library-popover-note">{t("library.noLoaders")}</p>}
          <div className="library-popover-divider" />
          <div className="library-popover-heading">{t("library.minecraftVersion")}</div>
          <div className="library-filter-values">{availableVersions.map((version) => <button key={version} type="button" role="menuitemcheckbox" aria-checked={filters.minecraftVersion === version} className="library-filter-option" onClick={() => filterByVersion(version)}><span className={`library-check ${filters.minecraftVersion === version ? "checked" : ""}`}>{filters.minecraftVersion === version ? <Check size={12} /> : null}</span>{version}</button>)}</div>
          <div className="library-popover-divider" />
          <div className="library-popover-heading">{t("library.status")}</div>
          {(["installed", "not-installed"] as LibraryStatusFilter[]).map((status) => <button key={status} type="button" role="menuitemcheckbox" aria-checked={filters.status === status} className="library-filter-option" onClick={() => filterByStatus(status)}><span className={`library-check ${filters.status === status ? "checked" : ""}`}>{filters.status === status ? <Check size={12} /> : null}</span>{status === "installed" ? t("library.installed") : t("library.notInstalled")}</button>)}
        </AnchoredPopover>
        <span className="library-toolbar-spacer" />
        <button
          type="button"
          className="library-control library-import"
          onClick={onImport}
        >
          <FolderInput size={17} />{t("library.import")}
        </button>
      </div>

      {activeFilterCount ? <div className="library-active-filters" aria-label={t("library.activeFilters")}>
        {filters.loader ? <button type="button" className="library-filter-chip" onClick={() => setFilters((current) => ({ ...current, loader: null }))}>{filters.loader}<X size={13} aria-hidden="true" /></button> : null}
        {filters.minecraftVersion ? <button type="button" className="library-filter-chip" onClick={() => setFilters((current) => ({ ...current, minecraftVersion: null }))}>{filters.minecraftVersion}<X size={13} aria-hidden="true" /></button> : null}
        {filters.status ? <button type="button" className="library-filter-chip" onClick={() => setFilters((current) => ({ ...current, status: null }))}>{filters.status === "installed" ? t("library.installed") : t("library.notInstalled")}<X size={13} aria-hidden="true" /></button> : null}
        {activeFilterCount > 1 ? <button type="button" className="library-clear-filters" onClick={() => setFilters(EMPTY_LIBRARY_FILTERS)}>{t("library.clearAll")}</button> : null}
      </div> : null}

      {isLoading ? <div className="empty-state"><h4>{t("browser.loading")}</h4></div> : null}
      {!isLoading && instances.length === 0 && groups.length === 0 ? <InstanceBrowser
        instances={[]}
        selectedInstanceId={selectedInstanceId}
        launchStates={launchStates}
        gameStateReady={gameStateReady}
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

      <Modal isOpen={groupDialog !== null} title={groupDialog?.id ? t("library.renameGroup") : t("library.createGroup")} onClose={() => { if (!groupSaving) setGroupDialog(null); }}>
        <form className="instance-form library-group-form" onSubmit={(event) => void saveGroup(event)}>
          <label><span>{t("library.groupName")}</span><input autoFocus maxLength={40} value={groupDialog?.name ?? ""} onChange={(event) => setGroupDialog((current) => current ? { ...current, name: event.target.value } : current)} /></label>
          {groupError ? <p className="instance-form-error" role="alert">{t(groupError)}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setGroupDialog(null)} disabled={groupSaving}>{t("library.cancel")}</Button>
            <Button type="submit" disabled={groupSaving}>{groupSaving ? t("library.saving") : groupDialog?.id ? t("library.save") : t("library.create")}</Button>
          </div>
        </form>
      </Modal>
    </PageContainer>
  );
}
