// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type {
  LauncherNotification,
  NotificationTranslation,
} from "./model";

export type NotificationTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export interface NotificationPresentation {
  title: string;
  message: string;
  actionLabel: string | null;
  translationUnavailable: boolean;
}

interface LegacyTranslation {
  title: NotificationTranslation;
  message: NotificationTranslation;
}

function exactLegacyTranslation(notification: LauncherNotification): LegacyTranslation | null {
  const { type: notificationType, title, message, instanceName } = notification;
  if (notificationType === "instance_created" && title === "Instance created" && instanceName && message === `${instanceName} was created.`) {
    return { title: { key: "events.instanceCreated.title" }, message: { key: "events.instanceCreated.message", params: { instanceName } } };
  }
  if (notificationType === "instance_imported" && title === "Instance imported" && instanceName && message === `${instanceName} was imported.`) {
    return { title: { key: "events.instanceImported.title" }, message: { key: "events.instanceImported.message", params: { instanceName } } };
  }
  if (notificationType === "instance_repaired" && title === "Instance repaired" && instanceName && message === `${instanceName} is ready to play.`) {
    return { title: { key: "events.instanceRepaired.title" }, message: { key: "events.instanceRepaired.message", params: { instanceName } } };
  }
  if (notificationType === "instance_exported" && title === "Instance exported" && instanceName && message === `${instanceName} was exported successfully.`) {
    return { title: { key: "events.instanceExported.title" }, message: { key: "events.instanceExported.message", params: { instanceName } } };
  }
  if (notificationType === "installation_completed" && title === "Installation complete" && instanceName && message === `Minecraft is ready for ${instanceName}.`) {
    return { title: { key: "events.installationCompleted.title" }, message: { key: "events.installationCompleted.message", params: { instanceName } } };
  }
  if (notificationType === "installation_completed" && title === "Content installed" && instanceName) {
    const suffix = ` was installed in ${instanceName}.`;
    if (message.endsWith(suffix)) {
      const contentName = message.slice(0, -suffix.length);
      if (contentName) return { title: { key: "events.contentInstalled.title" }, message: { key: "events.contentInstalled.message", params: { contentName, instanceName } } };
    }
  }
  if (notificationType === "installation_failed" && title === "Installation failed") {
    if (instanceName && message === `Could not install Minecraft for ${instanceName}.`) {
      return { title: { key: "events.installationFailed.title" }, message: { key: "events.installationFailed.forInstance", params: { instanceName } } };
    }
    if (!instanceName && message === "Could not complete the Minecraft installation.") {
      return { title: { key: "events.installationFailed.title" }, message: { key: "events.installationFailed.generic" } };
    }
    const prefix = "Could not install ";
    const suffix = instanceName ? ` in ${instanceName}.` : ".";
    if (message.startsWith(prefix) && message.endsWith(suffix)) {
      const contentName = message.slice(prefix.length, -suffix.length);
      if (contentName) {
        return {
          title: { key: "events.contentInstallFailed.title" },
          message: instanceName
            ? { key: "events.contentInstallFailed.inInstance", params: { contentName, instanceName } }
            : { key: "events.contentInstallFailed.generic", params: { contentName } },
        };
      }
    }
  }
  if (notificationType === "download_cancelled" && title === "Download cancelled") {
    if (instanceName && message === `The Minecraft installation for ${instanceName} was cancelled.`) {
      return { title: { key: "events.downloadCancelled.title" }, message: { key: "events.downloadCancelled.forInstance", params: { instanceName } } };
    }
    if (!instanceName && message === "The download was cancelled.") {
      return { title: { key: "events.downloadCancelled.title" }, message: { key: "events.downloadCancelled.generic" } };
    }
  }
  if (notificationType === "update_available" && title === "Update available") {
    const suffix = " has an update available: v";
    const marker = message.lastIndexOf(suffix);
    if (marker > 0 && message.endsWith(".")) {
      const contentName = message.slice(0, marker);
      const version = message.slice(marker + suffix.length, -1);
      if (contentName && version) return { title: { key: "events.updateAvailable.title" }, message: { key: "events.updateAvailable.message", params: { contentName, version } } };
    }
  }
  if (notificationType === "content_updated" && title === "Content updated" && instanceName) {
    const suffix = ` in ${instanceName}.`;
    const marker = message.lastIndexOf(" was updated to v");
    if (marker > 0 && message.endsWith(suffix)) {
      const contentName = message.slice(0, marker);
      const version = message.slice(marker + " was updated to v".length, -suffix.length);
      if (contentName && version) return { title: { key: "events.contentUpdated.title" }, message: { key: "events.contentUpdated.message", params: { contentName, version, instanceName } } };
    }
  }
  if (notificationType === "update_failed" && title === "Update failed" && instanceName) {
    const prefix = "Could not update ";
    const suffix = ` in ${instanceName}.`;
    if (message.startsWith(prefix) && message.endsWith(suffix)) {
      const contentName = message.slice(prefix.length, -suffix.length);
      if (contentName) return { title: { key: "events.updateFailed.title" }, message: { key: "events.updateFailed.message", params: { contentName, instanceName } } };
    }
  }
  if (notificationType === "updates_completed" && instanceName) {
    const suffix = ` failed in ${instanceName}.`;
    const marker = " updated, ";
    const split = message.indexOf(marker);
    if (split > 0 && message.endsWith(suffix)) {
      const updated = Number(message.slice(0, split));
      const failed = Number(message.slice(split + marker.length, -suffix.length));
      const partial = failed > 0;
      const expectedTitle = partial ? "Updates partially complete" : "Updates complete";
      if (Number.isInteger(updated) && Number.isInteger(failed) && updated >= 0 && failed >= 0 && title === expectedTitle) {
        return {
          title: { key: partial ? "events.updatesCompleted.partialTitle" : "events.updatesCompleted.title" },
          message: { key: "events.updatesCompleted.message", params: { updated, failed, instanceName } },
        };
      }
    }
  }
  if (notificationType === "launch_failed" && title === "Minecraft failed to launch") {
    if (message === "The selected Java runtime could not be started.") {
      return { title: { key: "events.launchFailed.title" }, message: { key: "events.launchFailed.java" } };
    }
    if (message === "Minecraft stopped before it finished launching.") {
      return { title: { key: "events.launchFailed.title" }, message: { key: "events.launchFailed.generic" } };
    }
  }
  if (notificationType === "download_failed" && title === "Download failed") {
    if (message === "Unable to download content from Modrinth.") {
      return { title: { key: "events.downloadFailed.title" }, message: { key: "events.downloadFailed.modrinth" } };
    }
    if (message === "A Minecraft file could not be downloaded.") {
      return { title: { key: "events.downloadFailed.title" }, message: { key: "events.downloadFailed.minecraft" } };
    }
  }
  return null;
}

function translateReference(reference: NotificationTranslation, translate: NotificationTranslator) {
  const value = translate(reference.key, reference.params);
  return value === reference.key ? null : value;
}

export function presentNotification(
  notification: LauncherNotification,
  translate: NotificationTranslator,
): NotificationPresentation {
  const legacy = exactLegacyTranslation(notification);
  const titleReference = notification.titleTranslation ?? legacy?.title;
  const messageReference = notification.messageTranslation ?? legacy?.message;
  const title = titleReference ? translateReference(titleReference, translate) : null;
  const message = messageReference ? translateReference(messageReference, translate) : null;
  const translated = title !== null && message !== null;
  const actionLabel = notification.action
    ? translate(notification.action.destination === "downloads" ? "actions.viewDownloads" : "actions.viewInstance")
    : null;

  return {
    title: translated ? title : notification.title,
    message: translated ? message : notification.message,
    actionLabel,
    translationUnavailable: !translated,
  };
}
