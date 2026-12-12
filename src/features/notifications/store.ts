// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { LauncherNotification } from "./model";

export const NOTIFICATION_RETENTION_LIMIT = 200;

export function insertNotification(current: LauncherNotification[], incoming: LauncherNotification) {
  if (incoming.dedupeKey && current.some((item) => item.dedupeKey === incoming.dedupeKey)) return current;
  return [incoming, ...current].slice(0, NOTIFICATION_RETENTION_LIMIT);
}

export function mergeNotifications(current: LauncherNotification[], persisted: LauncherNotification[]) {
  const notificationsById = new Map(persisted.map((notification) => [notification.id, notification]));
  for (const notification of current) notificationsById.set(notification.id, notification);
  return [...notificationsById.values()]
    .sort((left, right) => right.timestamp - left.timestamp)
    .slice(0, NOTIFICATION_RETENTION_LIMIT);
}

export function markNotificationRead(current: LauncherNotification[], id: string) {
  return current.map((item) => item.id === id ? { ...item, read: true } : item);
}

export function markAllNotificationsRead(current: LauncherNotification[]) {
  return current.map((item) => item.read ? item : { ...item, read: true });
}

export function dismissNotification(current: LauncherNotification[], id: string) {
  return current.filter((item) => item.id !== id);
}

export function clearNotifications() {
  return [];
}

export function unreadNotificationCount(notifications: LauncherNotification[]) {
  return notifications.reduce((count, notification) => count + Number(!notification.read), 0);
}

export function unreadBadgeLabel(count: number) {
  return count > 9 ? "9+" : count > 0 ? String(count) : null;
}
