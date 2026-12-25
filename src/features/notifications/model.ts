// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { sanitizeSensitiveText } from "../errors/runtime.ts";

export type NotificationSeverity = "success" | "info" | "warning" | "error";
export type NotificationType =
  | "download_failed"
  | "download_cancelled"
  | "installation_completed"
  | "installation_failed"
  | "update_available"
  | "content_updated"
  | "update_failed"
  | "updates_completed"
  | "instance_created"
  | "instance_repaired"
  | "instance_imported"
  | "instance_exported"
  | "launch_failed"
  | "launcher_notice";

export type NotificationDestination = "downloads" | "instance_details";

export interface NotificationAction {
  label: string;
  destination: NotificationDestination;
  instanceId: string | null;
}

export interface NotificationTranslation {
  key: string;
  params?: Record<string, string | number>;
}

export interface NotificationInput {
  type: NotificationType;
  title: string;
  message: string;
  severity: NotificationSeverity;
  instanceId: string | null;
  instanceName: string | null;
  contentId: string | null;
  action: NotificationAction | null;
  dedupeKey: string | null;
  persistent: boolean;
  titleTranslation?: NotificationTranslation;
  messageTranslation?: NotificationTranslation;
}

export interface LauncherNotification extends NotificationInput {
  id: string;
  timestamp: number;
  read: boolean;
}

interface InstanceSummary {
  id: string;
  name: string;
}

function notification(
  type: NotificationType,
  title: string,
  message: string,
  severity: NotificationSeverity,
  instance: InstanceSummary | null = null,
  contentId: string | null = null,
  action: NotificationAction | null = null,
  dedupeKey: string | null = null,
  titleTranslation?: NotificationTranslation,
  messageTranslation?: NotificationTranslation,
): NotificationInput {
  return {
    type,
    title,
    message,
    severity,
    instanceId: instance?.id ?? null,
    instanceName: instance?.name ?? null,
    contentId,
    action,
    dedupeKey,
    persistent: true,
    titleTranslation,
    messageTranslation,
  };
}

function instanceAction(instance: InstanceSummary | null): NotificationAction | null {
  return instance ? { label: "actions.viewInstance", destination: "instance_details", instanceId: instance.id } : null;
}

function downloadsAction(): NotificationAction {
  return { label: "actions.viewDownloads", destination: "downloads", instanceId: null };
}

export function instanceCreatedNotification(instance: InstanceSummary) {
  return notification("instance_created", "Instance created", `${instance.name} was created.`, "success", instance, null, instanceAction(instance), null,
    { key: "events.instanceCreated.title" },
    { key: "events.instanceCreated.message", params: { instanceName: instance.name } });
}

export function instanceImportedNotification(instance: InstanceSummary) {
  return notification("instance_imported", "Instance imported", `${instance.name} was imported.`, "success", instance, null, instanceAction(instance), null,
    { key: "events.instanceImported.title" },
    { key: "events.instanceImported.message", params: { instanceName: instance.name } });
}

export function instanceRepairedNotification(instance: InstanceSummary) {
  return notification("instance_repaired", "Instance repaired", `${instance.name} is ready to play.`, "success", instance, null, instanceAction(instance), null,
    { key: "events.instanceRepaired.title" },
    { key: "events.instanceRepaired.message", params: { instanceName: instance.name } });
}

export function instanceExportedNotification(instance: InstanceSummary) {
  return notification("instance_exported", "Instance exported", `${instance.name} was exported successfully.`, "success", instance, null, instanceAction(instance), null,
    { key: "events.instanceExported.title" },
    { key: "events.instanceExported.message", params: { instanceName: instance.name } });
}

export function installationCompletedNotification(instance: InstanceSummary) {
  return notification("installation_completed", "Installation complete", `Minecraft is ready for ${instance.name}.`, "success", instance, null, instanceAction(instance), null,
    { key: "events.installationCompleted.title" },
    { key: "events.installationCompleted.message", params: { instanceName: instance.name } });
}

export function installationFailedNotification(instance: InstanceSummary | null) {
  const name = instance?.name;
  return notification(
    "installation_failed",
    "Installation failed",
    name ? `Could not install Minecraft for ${name}.` : "Could not complete the Minecraft installation.",
    "error",
    instance,
    null,
    downloadsAction(),
    null,
    { key: "events.installationFailed.title" },
    name
      ? { key: "events.installationFailed.forInstance", params: { instanceName: name } }
      : { key: "events.installationFailed.generic" },
  );
}

export function downloadCancelledNotification(instance: InstanceSummary | null) {
  return notification(
    "download_cancelled",
    "Download cancelled",
    instance ? `The Minecraft installation for ${instance.name} was cancelled.` : "The download was cancelled.",
    "info",
    instance,
    null,
    downloadsAction(),
    null,
    { key: "events.downloadCancelled.title" },
    instance
      ? { key: "events.downloadCancelled.forInstance", params: { instanceName: instance.name } }
      : { key: "events.downloadCancelled.generic" },
  );
}

export function contentInstalledNotification(instance: InstanceSummary, contentName: string, contentId: string) {
  return notification(
    "installation_completed",
    "Content installed",
    `${contentName} was installed in ${instance.name}.`,
    "success",
    instance,
    contentId,
    instanceAction(instance),
    null,
    { key: "events.contentInstalled.title" },
    { key: "events.contentInstalled.message", params: { contentName, instanceName: instance.name } },
  );
}

export function contentInstallFailedNotification(instance: InstanceSummary | null, contentName: string, contentId: string) {
  return notification(
    "installation_failed",
    "Installation failed",
    `Could not install ${contentName}${instance ? ` in ${instance.name}` : ""}.`,
    "error",
    instance,
    contentId,
    instanceAction(instance),
    null,
    { key: "events.contentInstallFailed.title" },
    instance
      ? { key: "events.contentInstallFailed.inInstance", params: { contentName, instanceName: instance.name } }
      : { key: "events.contentInstallFailed.generic", params: { contentName } },
  );
}

export function updateAvailableNotification(
  instance: InstanceSummary,
  projectId: string,
  contentId: string,
  contentName: string,
  version: string,
) {
  return notification(
    "update_available",
    "Update available",
    `${contentName} has an update available: v${version}.`,
    "info",
    instance,
    contentId,
    instanceAction(instance),
    `update_available:${instance.id}:${projectId}:${version}`,
    { key: "events.updateAvailable.title" },
    { key: "events.updateAvailable.message", params: { contentName, version } },
  );
}

export function contentUpdatedNotification(instance: InstanceSummary, contentName: string, contentId: string, version: string) {
  return notification(
    "content_updated",
    "Content updated",
    `${contentName} was updated to v${version} in ${instance.name}.`,
    "success",
    instance,
    contentId,
    instanceAction(instance),
    null,
    { key: "events.contentUpdated.title" },
    { key: "events.contentUpdated.message", params: { contentName, version, instanceName: instance.name } },
  );
}

export function updateFailedNotification(instance: InstanceSummary, contentName: string, contentId: string) {
  return notification(
    "update_failed",
    "Update failed",
    `Could not update ${contentName} in ${instance.name}.`,
    "error",
    instance,
    contentId,
    instanceAction(instance),
    null,
    { key: "events.updateFailed.title" },
    { key: "events.updateFailed.message", params: { contentName, instanceName: instance.name } },
  );
}

export function updatesCompletedNotification(instance: InstanceSummary, updated: number, failed: number) {
  return notification(
    "updates_completed",
    failed ? "Updates partially complete" : "Updates complete",
    `${updated} updated, ${failed} failed in ${instance.name}.`,
    failed ? "warning" : "success",
    instance,
    null,
    instanceAction(instance),
    `updates_completed:${instance.id}:${Date.now()}`,
    { key: failed ? "events.updatesCompleted.partialTitle" : "events.updatesCompleted.title" },
    { key: "events.updatesCompleted.message", params: { updated, failed, instanceName: instance.name } },
  );
}

export function launchFailedNotification(
  instance: InstanceSummary,
  message?: string,
  sessionId?: string,
) {
  const safeMessage = message === "java"
    ? "The selected Java runtime could not be started."
    : message
      ? sanitizeSensitiveText(message)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 350)
      : "Minecraft stopped before it finished launching.";
  const messageTranslation = message === "java"
    ? { key: "events.launchFailed.java" }
    : message
      ? { key: "events.launchFailed.details", params: { details: safeMessage } }
      : { key: "events.launchFailed.generic" };
  return notification(
    "launch_failed",
    "Minecraft failed to launch",
    safeMessage,
    "error",
    instance,
    null,
    instanceAction(instance),
    sessionId
      ? `minecraft-session-failed:${sessionId}`
      : `launch_failed:${instance.id}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    { key: "events.launchFailed.title" },
    messageTranslation,
  );
}

export function downloadFailedNotification(message: "modrinth" | "minecraft", instance: InstanceSummary | null) {
  return notification(
    "download_failed",
    "Download failed",
    message === "modrinth" ? "Unable to download content from Modrinth." : "A Minecraft file could not be downloaded.",
    "error",
    instance,
    null,
    downloadsAction(),
    null,
    { key: "events.downloadFailed.title" },
    message === "modrinth"
      ? { key: "events.downloadFailed.modrinth" }
      : { key: "events.downloadFailed.minecraft" },
  );
}

export type NotificationGroupKey = "now" | "today" | "earlier";

export function notificationGroup(timestamp: number, now = Date.now()): NotificationGroupKey {
  const age = Math.max(0, now - timestamp * 1000);
  if (!Number.isFinite(age)) return "earlier";
  if (age < 5 * 60 * 1000) return "now";
  const itemDate = new Date(timestamp * 1000);
  const currentDate = new Date(now);
  if (itemDate.getFullYear() === currentDate.getFullYear()
    && itemDate.getMonth() === currentDate.getMonth()
    && itemDate.getDate() === currentDate.getDate()) return "today";
  return "earlier";
}

export function relativeNotificationTime(timestamp: number, now = Date.now()) {
  const elapsed = now - timestamp * 1000;
  if (!Number.isFinite(elapsed)) return { key: "time.dateUnavailable" };
  const minutes = Math.floor(Math.max(0, elapsed) / 60_000);
  if (minutes < 1) return { key: "time.justNow" };
  if (minutes < 60) return { key: "time.minutesAgo", params: { count: minutes } };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { key: "time.hoursAgo", params: { count: hours } };
  const days = Math.floor(hours / 24);
  return { key: "time.daysAgo", params: { count: days } };
}
