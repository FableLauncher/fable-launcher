// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { Box, Grid3X3, List, Plus, Search } from "lucide-react";
import type { ChangeEvent, ReactNode } from "react";
import type { Instance, InstanceOrganization, LibraryGroup, MinecraftInstallProgress, MinecraftLaunchState } from "../../types/instance";
import { Button } from "../ui/Button";
import type { InstanceAction } from "./InstanceActionMenu";
import { CreateInstanceCard, InstanceCard } from "./InstanceCard";

interface InstanceBrowserProps {
  instances: Instance[];
  selectedInstanceId: string | null;
  launchStates: Record<string, MinecraftLaunchState>;
  installationProgress?: Record<string, MinecraftInstallProgress>;
  onSelectInstance: (instanceId: string) => void;
  title?: string;
  description?: string;
  view: "grid" | "list";
  onViewChange: (view: "grid" | "list") => void;
  onSearch: (value: string) => void;
  searchValue: string;
  onCreate: () => void;
  onPlay: (instanceId: string) => void;
  onStop: (instanceId: string) => void;
  onInstall: (instanceId: string) => void;
  onMore: (instanceId: string) => void;
  onOpenDetails?: (instanceId: string) => void;
  onInstanceAction?: (instanceId: string, action: InstanceAction) => void;
  showHeaderActions?: boolean;
  libraryLayout?: boolean;
  showCreateCard?: boolean;
  isLoading?: boolean;
  organization?: Record<string, InstanceOrganization>;
  groups?: LibraryGroup[];
  onGroupMembershipChange?: (instanceId: string, groupId: string, included: boolean) => void;
  emptyState?: ReactNode;
}

export function InstanceBrowser({
  instances,
  selectedInstanceId,
  launchStates,
  installationProgress = {},
  onSelectInstance,
  title,
  description,
  view,
  onViewChange,
  onSearch,
  searchValue,
  onCreate,
  onPlay,
  onStop,
  onInstall,
  onMore,
  onOpenDetails,
  onInstanceAction,
  showHeaderActions = true,
  libraryLayout = false,
  showCreateCard = true,
  isLoading = false,
  organization = {},
  groups = [],
  onGroupMembershipChange,
  emptyState,
}: InstanceBrowserProps) {
  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>) => {
    onSearch(event.target.value);
  };

  return (
    <section className="instances-panel">
      {(title || description || showHeaderActions) && (
        <div className="section-header-row">
          <div className="section-title-wrap">
            {title ? <h3>{title}</h3> : null}
            {description ? <p>{description}</p> : null}
          </div>

          {showHeaderActions ? (
            <div className="toolbar-actions">
              <label className="search-bar compact-search" aria-label="Search instances">
                <Search size={15} />
                <input type="search" value={searchValue} onChange={handleSearchChange} placeholder="Search instances..." />
              </label>

              <div className="view-toggle" aria-label="Instance view toggle">
                <button type="button" className={view === "grid" ? "active" : ""} onClick={() => onViewChange("grid")} aria-label="Grid view">
                  <Grid3X3 size={14} />
                </button>
                <button type="button" className={view === "list" ? "active" : ""} onClick={() => onViewChange("list")} aria-label="List view">
                  <List size={14} />
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {isLoading ? (
        <div className="empty-state"><h4>Loading instances...</h4></div>
      ) : instances.length === 0 && emptyState ? emptyState : instances.length === 0 ? (
        <div className={`empty-state ${libraryLayout ? "library-empty-state" : ""}`.trim()}>
          {libraryLayout && !searchValue ? <Box size={38} aria-hidden="true" /> : null}
          <h4>{searchValue ? "No instances match your search." : libraryLayout ? "No instances yet" : "No Minecraft instances yet."}</h4>
          <p>{searchValue ? "Try a different keyword." : libraryLayout ? "Create an instance to start building your library." : "Create a Vanilla profile to get started."}</p>
          {!searchValue && libraryLayout ? <Button type="button" variant="primary" icon={<Plus size={16} />} onClick={onCreate}>Create instance</Button> : null}
          {!searchValue && !libraryLayout && showCreateCard ? <CreateInstanceCard onCreate={onCreate} /> : null}
        </div>
      ) : view === "grid" ? (
        <div className={libraryLayout ? "library-instance-grid" : "instance-grid"}>
          {instances.map((instance) => (
            <InstanceCard key={instance.id} instance={instance} isSelected={instance.id === selectedInstanceId} launchState={launchStates[instance.id]} installationProgress={installationProgress[instance.id]} onSelect={onSelectInstance} onPlay={onPlay} onStop={onStop} onInstall={onInstall} onMore={onMore} onInstanceAction={onInstanceAction} onOpenDetails={onOpenDetails} libraryTile={libraryLayout} organization={organization[instance.id]} groups={groups} onGroupMembershipChange={onGroupMembershipChange} />
          ))}
          {showCreateCard ? <CreateInstanceCard onCreate={onCreate} /> : null}
        </div>
      ) : (
        <div className="instance-list">
          {instances.map((instance) => (
            <InstanceCard key={instance.id} instance={instance} isSelected={instance.id === selectedInstanceId} launchState={launchStates[instance.id]} installationProgress={installationProgress[instance.id]} onSelect={onSelectInstance} onPlay={onPlay} onStop={onStop} onInstall={onInstall} onMore={onMore} onInstanceAction={onInstanceAction} onOpenDetails={onOpenDetails} compact />
          ))}
          {showCreateCard ? <CreateInstanceCard onCreate={onCreate} /> : null}
        </div>
      )}

    </section>
  );
}
