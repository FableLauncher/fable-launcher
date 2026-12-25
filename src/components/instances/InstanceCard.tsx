// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { Box, Check, Circle, Download, Ellipsis, Gamepad2, Pin, Play, Plus, Square } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { loaderLabels } from "../../types/instance";
import { Button } from "../ui/Button";
import { InstanceIconImage } from "./InstanceIconImage";
import { InstanceActionMenu, type InstanceAction } from "./InstanceActionMenu";
import type { Instance, InstanceOrganization, LibraryGroup, MinecraftInstallProgress, MinecraftLaunchState } from "../../types/instance";

interface InstanceCardProps {
  instance: Instance;
  isSelected?: boolean;
  launchState?: MinecraftLaunchState;
  gameStateReady?: boolean;
  installationProgress?: MinecraftInstallProgress;
  onSelect: (instanceId: string) => void;
  onPlay: (instanceId: string) => void;
  onStop: (instanceId: string) => void;
  onInstall: (instanceId: string) => void;
  onMore: (instanceId: string) => void;
  onInstanceAction?: (instanceId: string, action: InstanceAction) => void;
  onOpenDetails?: (instanceId: string) => void;
  groups?: LibraryGroup[];
  onGroupMembershipChange?: (instanceId: string, groupId: string, included: boolean) => void;
  compact?: boolean;
  libraryTile?: boolean;
  organization?: InstanceOrganization;
}

export function InstanceCard({ instance, isSelected = false, launchState = "ready", gameStateReady = true, installationProgress, onSelect, onPlay, onStop, onInstall, onMore, onInstanceAction, onOpenDetails, groups = [], onGroupMembershipChange, compact = false, libraryTile = false, organization }: InstanceCardProps) {
  const { t } = useTranslation("instances");
  const installed = instance.status === "ready";
  const installing = instance.status === "installing";
  const running = launchState === "running";
  const launching = launchState === "launching";
  const stopping = launchState === "stopping";
  const launchFailed = launchState === "error";
  const visibleStatus = running ? t("card.status.running") : launching ? t("card.status.launching") : stopping ? t("card.status.stopping") : launchFailed ? t("card.status.launchFailed") : installing ? t("card.status.installing") : instance.status === "failed" ? t("card.status.installFailed") : installed ? t("card.status.ready") : t("card.status.notInstalled");
  const versionPolicyLabel = instance.versionPolicy === "latest_release"
    ? t("card.followingLatestRelease")
    : instance.versionPolicy === "latest_snapshot" ? t("card.followingLatestSnapshot") : null;
  const versionWarning = instance.versionUpdateErrorCode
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
    : instance.versionUpdateError
        ? t("card.versionWarnings.check_failed")
        : null;
  const statusClass = running ? "running" : launching || stopping || installing ? "busy" : launchFailed || instance.status === "failed" ? "failed" : "ready";
  const action = running ? onStop : installed ? onPlay : onInstall;
  const managedVersionUnresolved = instance.versionPolicy !== "pinned" && !instance.versionResolved;
  const actionLabel = managedVersionUnresolved ? t("card.waitingForVersion") : running ? t("card.actions.stop") : launching ? t("card.actions.launching") : stopping ? t("card.actions.stopping") : installed ? t("card.actions.play") : installing ? t("card.actions.installing") : instance.status === "failed" ? t("card.actions.retryInstall") : t("card.actions.install");
  const actionIcon = running ? <Square size={14} /> : installed ? <Play size={14} /> : <Download size={14} />;
  const actionDisabled = installing || launching || stopping || (installed && !gameStateReady);
  const openDetails = () => onOpenDetails?.(instance.id);
  const stopCardClick = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => event.stopPropagation();
  const lastPlayed = instance.lastPlayed ? new Date(instance.lastPlayed * 1000).toLocaleDateString() : t("card.neverPlayed");
  const isCheckingVersion = !instance.minecraftVersion && !instance.versionResolved && !instance.versionUpdateError;
  const displayedVersion = instance.minecraftVersion || t(isCheckingVersion ? "card.checkingVersion" : "card.versionUnavailable");
  const managedTargetLabel = instance.managedTargetVersion
    ? t(installing ? "card.updatingTo" : "card.updateAvailableTo", { version: instance.managedTargetVersion })
    : null;

  if (libraryTile) {
    return (
      <article
        className={`library-instance-card ${isSelected ? "selected" : ""}`.trim()}
        onClick={onOpenDetails ? openDetails : undefined}
      >
        <div className="library-instance-art">
          <InstanceIconImage icon={instance.icon} fallback={<Box size={78} strokeWidth={1.25} aria-hidden="true" />} />
          <div className="library-instance-card-actions">
            {onInstanceAction ? <InstanceActionMenu
              instanceName={instance.name}
              libraryMenu={libraryTile}
              groups={groups}
              groupIds={organization?.groupIds ?? (organization?.groupId ? [organization.groupId] : [])}
              onGroupToggle={(groupId, included) => onGroupMembershipChange?.(instance.id, groupId, included)}
              onAction={(selectedAction) => onInstanceAction(instance.id, selectedAction)}
            /> : <button type="button" className="icon-button"             aria-label={t("libraryActions.moreActionsFor", { instanceName: instance.name })} onClick={(event) => { stopCardClick(event); onMore(instance.id); }}><Ellipsis size={16} /></button>}
          </div>
          <button
            type="button"
            className={`library-instance-play ${installed && !running ? "play" : ""} ${running ? "running" : ""}`.trim()}
            aria-label={actionLabel}
            aria-busy={actionDisabled || undefined}
            title={actionLabel}
            onClick={(event) => { stopCardClick(event); action(instance.id); }}
            disabled={actionDisabled || managedVersionUnresolved}
          >
            {actionIcon}
          </button>
        </div>
        <div
          className="library-instance-copy"
          onClick={onOpenDetails ? (event) => { stopCardClick(event); openDetails(); } : undefined}
          onKeyDown={onOpenDetails ? (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            openDetails();
          } : undefined}
          role={onOpenDetails ? "button" : undefined}
          tabIndex={onOpenDetails ? 0 : undefined}
        >
          <strong title={instance.name}>{instance.name}</strong>
          <span className="library-instance-meta">{loaderLabels[instance.loader]} {displayedVersion}</span>
          {versionPolicyLabel ? <small className="library-instance-version-policy">{versionPolicyLabel}</small> : null}
          {managedTargetLabel ? <small className="instance-card-update-target">{managedTargetLabel}</small> : null}
          {versionWarning ? <small className="library-instance-version-warning" role="status" title={versionWarning}>{versionWarning}</small> : null}
          <div className="library-instance-status-row">
            <span className={`library-instance-state ${statusClass}`}><i aria-hidden="true" />{visibleStatus}</span>
            {organization?.pinned ? <span className="library-instance-pin"><Pin size={13} aria-hidden="true" />{t("card.pinned")}</span> : null}
          </div>
          {installing ? <div className="library-instance-progress" aria-label={t("card.installationProgress")}>
            <span>{installationProgress?.phase ?? t("card.preparing")}{installationProgress && installationProgress.total > 0 ? ` · ${Math.round(installationProgress.percentage)}%` : ""}</span>
            {installationProgress && installationProgress.total > 0 ? <progress max={100} value={installationProgress.percentage} /> : <progress />}
          </div> : null}
        </div>
      </article>
    );
  }

  if (compact) {
    return (
      <div
        className={`instance-row ${isSelected ? "selected" : ""}`}
        onClick={onOpenDetails ? openDetails : undefined}
        onKeyDown={onOpenDetails ? (event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openDetails();
          }
        } : undefined}
        role={onOpenDetails ? "button" : undefined}
        tabIndex={onOpenDetails ? 0 : undefined}
      >
        <div className="instance-thumb" aria-hidden="true"><InstanceIconImage icon={instance.icon} fallback={<span>{instance.name.slice(0, 1).toUpperCase()}</span>} /></div>
        <div className="instance-row-main">
          <div>
            <strong>{instance.name}</strong>
            <span>{t("card.minecraft")} {displayedVersion} · {loaderLabels[instance.loader]}</span>
            {managedTargetLabel ? <small className="instance-card-update-target">{managedTargetLabel}</small> : null}
            {versionWarning ? <small className="instance-card-version-warning" role="status">{versionWarning}</small> : null}
          </div>
          <span className={`instance-state ${statusClass}`}>{visibleStatus}</span>
          <small>{lastPlayed}</small>
          <span>{instance.memoryMax / 1024} GB</span>
        </div>
        <div className="instance-row-actions">
          <button type="button" className={`instance-select-button ${isSelected ? "active" : ""}`} aria-label={t("card.selectInstance", { instanceName: instance.name })} aria-pressed={isSelected} onClick={(event) => { stopCardClick(event); onSelect(instance.id); }}>
            {isSelected ? <Check size={15} /> : <Circle size={15} />}
          </button>
          <Button type="button" variant={running ? "danger" : "secondary"} icon={actionIcon} onClick={(event) => { stopCardClick(event); action(instance.id); }} disabled={actionDisabled}>
            {actionLabel}
          </Button>
          {onInstanceAction ? <InstanceActionMenu instanceName={instance.name} onAction={(action) => onInstanceAction(instance.id, action)} /> : (
            <button type="button" className="icon-button" aria-label={t("libraryActions.moreActionsFor", { instanceName: instance.name })} onClick={(event) => { stopCardClick(event); onMore(instance.id); }}>
              <Ellipsis size={16} />
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <article
      className={`instance-card ${isSelected ? "selected" : ""} ${onOpenDetails ? "clickable" : ""}`}
      onClick={onOpenDetails ? openDetails : undefined}
      onKeyDown={onOpenDetails ? (event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openDetails();
        }
      } : undefined}
      role={onOpenDetails ? "button" : undefined}
      tabIndex={onOpenDetails ? 0 : undefined}
    >
      <div className="instance-card-media">
        <InstanceIconImage icon={instance.icon} fallback={<div className="instance-card-media-fallback">{instance.name.slice(0, 1).toUpperCase()}</div>} />
        {onInstanceAction ? <InstanceActionMenu instanceName={instance.name} onAction={(action) => onInstanceAction(instance.id, action)} /> : (
          <button type="button" className="instance-card-menu" aria-label={t("libraryActions.moreActionsFor", { instanceName: instance.name })} onClick={(event) => { stopCardClick(event); onMore(instance.id); }}>
            <Ellipsis size={15} />
          </button>
        )}
      </div>

      <div className="instance-card-body">
        <div className="instance-card-header">
          <div className="instance-card-identity">
            <div className="instance-card-icon" aria-hidden="true"><InstanceIconImage icon={instance.icon} fallback={<span>{instance.name.slice(0, 1).toUpperCase()}</span>} /></div>
            <div>
              <h4>{instance.name}</h4>
              {instance.modpackInstall?.projectTitle ? <small className="instance-card-original-title" title={instance.modpackInstall.projectTitle}>{instance.modpackInstall.projectTitle}</small> : null}
              <span>{t("card.minecraft")} {displayedVersion}</span>
              {managedTargetLabel ? <small className="instance-card-update-target">{managedTargetLabel}</small> : null}
              {versionWarning ? <small className="instance-card-version-warning" role="status">{versionWarning}</small> : null}
            </div>
          </div>
        </div>

        <div className="instance-meta">
          <span>{loaderLabels[instance.loader]}{instance.loaderVersion ? ` ${instance.loaderVersion}` : ""}</span>
          <span className={`instance-state ${statusClass}`}><i aria-hidden="true" />{visibleStatus}</span>
        </div>

        <div className="instance-card-footer">
          <Button type="button" variant={running ? "danger" : installed ? "primary" : "secondary"} icon={running ? <Square size={14} /> : installed ? actionIcon : <Gamepad2 size={14} />} onClick={(event) => { stopCardClick(event); action(instance.id); }} disabled={actionDisabled}>
            {actionLabel}
          </Button>
        </div>
      </div>
    </article>
  );
}

interface CreateInstanceCardProps {
  onCreate: () => void;
}

export function CreateInstanceCard({ onCreate }: CreateInstanceCardProps) {
  const { t } = useTranslation("instances");
  return (
    <button type="button" className="instance-create-card" onClick={onCreate}>
      <div className="create-plus"><Plus size={38} /></div>
      <strong>{t("card.createNew")}</strong>
      <span>{t("card.startSomethingNew")}</span>
    </button>
  );
}
