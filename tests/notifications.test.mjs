// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  contentInstallFailedNotification,
  contentInstalledNotification,
  contentUpdatedNotification,
  downloadCancelledNotification,
  downloadFailedNotification,
  installationCompletedNotification,
  installationFailedNotification,
  instanceCreatedNotification,
  instanceExportedNotification,
  instanceImportedNotification,
  instanceRepairedNotification,
  launchFailedNotification,
  notificationGroup,
  relativeNotificationTime,
  updateAvailableNotification,
  updateFailedNotification,
  updatesCompletedNotification,
} from "../src/features/notifications/model.ts";
import {
  clearNotifications,
  dismissNotification,
  insertNotification,
  markAllNotificationsRead,
  markNotificationRead,
  NOTIFICATION_RETENTION_LIMIT,
  unreadBadgeLabel,
  unreadNotificationCount,
} from "../src/features/notifications/store.ts";

const instance = { id: "instance-1", name: "Survival Plus" };

function record(id, read = false, overrides = {}) {
  return {
    ...instanceCreatedNotification(instance),
    id,
    timestamp: 1_800_000_000,
    read,
    ...overrides,
  };
}

test("notification event builders create normalized persistent records", () => {
  const draft = instanceCreatedNotification(instance);
  assert.equal(draft.type, "instance_created");
  assert.equal(draft.title, "Instance created");
  assert.equal(draft.message, "Survival Plus was created.");
  assert.equal(draft.severity, "success");
  assert.equal(draft.persistent, true);
});

test("notifications preserve required fields and instance/content identifiers", () => {
  const draft = contentInstalledNotification(instance, "Sodium", "project-1");
  assert.equal(draft.instanceId, instance.id);
  assert.equal(draft.instanceName, instance.name);
  assert.equal(draft.contentId, "project-1");
  assert.equal(draft.action.instanceId, instance.id);
  assert.equal(draft.read, undefined);
});

test("new records are unread and individual mark-read changes only the target", () => {
  const items = [record("first"), record("second")];
  const updated = markNotificationRead(items, "first");
  assert.equal(updated[0].read, true);
  assert.equal(updated[1].read, false);
  assert.equal(items[0].read, false);
});

test("mark all as read updates every record", () => {
  assert.ok(markAllNotificationsRead([record("first"), record("second")]).every((item) => item.read));
});

test("individual dismissal removes only the requested record", () => {
  assert.deepEqual(dismissNotification([record("first"), record("second")], "first").map((item) => item.id), ["second"]);
});

test("clear history returns an empty notification list", () => {
  assert.deepEqual(clearNotifications(), []);
});

test("unread count excludes read notifications", () => {
  assert.equal(unreadNotificationCount([record("one"), record("two", true), record("three")]), 2);
});

test("unread badge is hidden at zero and capped above nine", () => {
  assert.equal(unreadBadgeLabel(0), null);
  assert.equal(unreadBadgeLabel(1), "1");
  assert.equal(unreadBadgeLabel(9), "9");
  assert.equal(unreadBadgeLabel(10), "9+");
});

test("frontend notification view remains bounded to the retention limit", () => {
  let notifications = [];
  for (let index = 0; index < NOTIFICATION_RETENTION_LIMIT + 5; index += 1) {
    notifications = insertNotification(notifications, record(String(index)));
  }
  assert.equal(notifications.length, NOTIFICATION_RETENTION_LIMIT);
});

test("duplicate update notification keys are not inserted twice", () => {
  const firstDraft = updateAvailableNotification(instance, "project-1", "record-1", "Sodium", "v2");
  const secondDraft = updateAvailableNotification(instance, "project-1", "record-2", "Sodium", "v2");
  const first = record("update-1", false, firstDraft);
  const duplicate = record("update-2", false, secondDraft);
  const afterFirst = insertNotification([], first);
  const afterSecond = insertNotification(afterFirst, duplicate);
  assert.equal(afterSecond.length, 1);
  assert.equal(afterSecond[0].dedupeKey, first.dedupeKey);
});

test("a new update target version creates a distinct notification", () => {
  const v2 = updateAvailableNotification(instance, "project-1", "record-1", "Sodium", "v2");
  const v3 = updateAvailableNotification(instance, "project-1", "record-1", "Sodium", "v3");
  assert.notEqual(v2.dedupeKey, v3.dedupeKey);
  assert.equal(insertNotification([record("v2", false, v2)], record("v3", false, v3)).length, 2);
});

test("download failures are errors with a real Downloads destination", () => {
  const draft = downloadFailedNotification("minecraft", instance);
  assert.equal(draft.type, "download_failed");
  assert.equal(draft.severity, "error");
  assert.equal(draft.action.destination, "downloads");
});

test("download cancellation is informational and instance-scoped", () => {
  const draft = downloadCancelledNotification(instance);
  assert.equal(draft.type, "download_cancelled");
  assert.equal(draft.severity, "info");
  assert.equal(draft.instanceId, instance.id);
});

test("installation success creates a success event", () => {
  const draft = installationCompletedNotification(instance);
  assert.equal(draft.type, "installation_completed");
  assert.equal(draft.severity, "success");
});

test("installation failure creates a safe error event", () => {
  const draft = installationFailedNotification(instance);
  assert.equal(draft.type, "installation_failed");
  assert.equal(draft.severity, "error");
  assert.match(draft.message, /Could not complete|Could not install/);
});

test("content installation success carries project and instance context", () => {
  const draft = contentInstalledNotification(instance, "Sodium", "project-1");
  assert.equal(draft.type, "installation_completed");
  assert.match(draft.message, /Sodium.*Survival Plus/);
  assert.equal(draft.contentId, "project-1");
});

test("content installation failure never includes raw error details", () => {
  const raw = "access_token=SECRET123 C:\\private\\trace";
  const draft = contentInstallFailedNotification(instance, "Sodium", "project-1");
  assert.equal(draft.type, "installation_failed");
  assert.equal(draft.severity, "error");
  assert.doesNotMatch(draft.message, /SECRET123|access_token|private|trace/);
  assert.equal(raw.includes(draft.message), false);
});

test("successful content updates include the target version", () => {
  const draft = contentUpdatedNotification(instance, "Sodium", "record-1", "v3");
  assert.equal(draft.type, "content_updated");
  assert.equal(draft.severity, "success");
  assert.match(draft.message, /v3/);
});

test("failed content updates are errors without provider stack details", () => {
  const draft = updateFailedNotification(instance, "Sodium", "record-1");
  assert.equal(draft.type, "update_failed");
  assert.equal(draft.severity, "error");
  assert.equal(draft.message, "Could not update Sodium in Survival Plus.");
});

test("Update All produces one accurate summary and warning severity for failures", () => {
  const partial = updatesCompletedNotification(instance, 5, 1);
  assert.equal(partial.type, "updates_completed");
  assert.equal(partial.severity, "warning");
  assert.match(partial.message, /5 updated, 1 failed/);
  assert.equal(updatesCompletedNotification(instance, 3, 0).severity, "success");
});

test("launch errors preserve sanitized diagnostics and include a valid instance destination", () => {
  const draft = launchFailedNotification(instance, "java");
  assert.equal(draft.type, "launch_failed");
  assert.equal(draft.severity, "error");
  assert.equal(draft.message, "The selected Java runtime could not be started.");
  assert.equal(draft.action.destination, "instance_details");
  assert.doesNotMatch(JSON.stringify(draft), /token|secret|stack|C:\\/i);

  const detailed = launchFailedNotification(instance, "No compatible Java runtime was found at C:\\Users\\name\\secret.exe");
  assert.match(detailed.message, /No compatible Java runtime was found/);
  assert.doesNotMatch(detailed.message, /C:\\|secret\.exe/i);
  assert.notEqual(draft.dedupeKey, detailed.dedupeKey);
});

test("instance event builders retain identifiers and safe actions", () => {
  for (const draft of [
    instanceCreatedNotification(instance),
    instanceImportedNotification(instance),
    instanceRepairedNotification(instance),
    instanceExportedNotification(instance),
  ]) {
    assert.equal(draft.instanceId, instance.id);
    assert.equal(draft.action.destination, "instance_details");
  }
});

test("notification serialization survives a reload-shaped JSON round trip", () => {
  const persisted = record("persisted", true, contentUpdatedNotification(instance, "Sodium", "record-1", "v4"));
  const restarted = JSON.parse(JSON.stringify([persisted]));
  assert.equal(restarted[0].id, "persisted");
  assert.equal(restarted[0].read, true);
  assert.equal(restarted[0].contentId, "record-1");
});

test("notification grouping uses Now, Today, and Earlier", () => {
  const now = new Date(2026, 9, 3, 12).getTime();
  const nowSeconds = Math.floor(now / 1000);
  const todaySeconds = Math.floor(new Date(2026, 9, 3, 8).getTime() / 1000);
  const earlierSeconds = Math.floor(new Date(2026, 9, 2, 23).getTime() / 1000);
  assert.equal(notificationGroup(nowSeconds, now), "Now");
  assert.equal(notificationGroup(todaySeconds, now), "Today");
  assert.equal(notificationGroup(earlierSeconds, now), "Earlier");
  assert.equal(relativeNotificationTime(nowSeconds, now), "Just now");
});

test("notification content stays plain text and never evaluates remote markup", () => {
  const draft = contentInstalledNotification(instance, "<img src=x onerror=alert(1)>", "project-1");
  assert.equal(draft.message, "<img src=x onerror=alert(1)> was installed in Survival Plus.");
  assert.equal(typeof draft.message, "string");
});
