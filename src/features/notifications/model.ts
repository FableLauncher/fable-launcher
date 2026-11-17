// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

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
  };
}

function instanceAction(instance: InstanceSummary | null): NotificationAction | null {
  return instance ? { label: "View instance", destination: "instance_details", instanceId: instance.id } : null;
}

function downloadsAction(): NotificationAction {
  return { label: "View downloads", destination: "downloads", instanceId: null };
}

export function instanceCreatedNotification(instance: InstanceSummary) {
  return notification("instance_created", "Instance created", `${instance.name} was created.`, "success", instance, null, instanceAction(instance));
}

export function instanceImportedNotification(instance: InstanceSummary) {
  return notification("instance_imported", "Instance imported", `${instance.name} was imported.`, "success", instance, null, instanceAction(instance));
}

export function instanceRepairedNotification(instance: InstanceSummary) {
  return notification("instance_repaired", "Instance repaired", `${instance.name} is ready to play.`, "success", instance, null, instanceAction(instance));
}

export function instanceExportedNotification(instance: InstanceSummary) {
  return notification("instance_exported", "Instance exported", `${instance.name} was exported successfully.`, "success", instance, null, instanceAction(instance));
}

export function installationCompletedNotification(instance: InstanceSummary) {
  return notification("installation_completed", "Installation complete", `Minecraft is ready for ${instance.name}.`, "success", instance, null, instanceAction(instance));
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
  );
}

export function launchFailedNotification(instance: InstanceSummary, message?: string) {
  const safeMessage = message === "java"
    ? "The selected Java runtime could not be started."
    : message
      ? message
        .replace(/\b(access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password)\b\s*[=:]\s*\S+/gi, "$1=<redacted>")
        .replace(/[A-Z]:\\[^\s]+/gi, "<path>")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 350)
      : "Minecraft stopped before it finished launching.";
  return notification(
    "launch_failed",
    "Minecraft failed to launch",
    safeMessage,
    "error",
    instance,
    null,
    instanceAction(instance),
    `launch_failed:${instance.id}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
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
  );
}

export function notificationGroup(timestamp: number, now = Date.now()) {
  const age = Math.max(0, now - timestamp * 1000);
  if (!Number.isFinite(age)) return "Earlier";
  if (age < 5 * 60 * 1000) return "Now";
  const itemDate = new Date(timestamp * 1000);
  const currentDate = new Date(now);
  if (itemDate.getFullYear() === currentDate.getFullYear()
    && itemDate.getMonth() === currentDate.getMonth()
    && itemDate.getDate() === currentDate.getDate()) return "Today";
  return "Earlier";
}

export function relativeNotificationTime(timestamp: number, now = Date.now()) {
  const elapsed = now - timestamp * 1000;
  if (!Number.isFinite(elapsed)) return "Date unavailable";
  const minutes = Math.floor(Math.max(0, elapsed) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
