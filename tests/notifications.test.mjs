// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

function legacyRecord(draft, id = "legacy") {
  const { titleTranslation, messageTranslation, ...historical } = draft;
  return { ...historical, id, timestamp: 1_800_000_000, read: false };
}

test("notification event builders create normalized persistent records", () => {
  const draft = instanceCreatedNotification(instance);
  assert.equal(draft.type, "instance_created");
  assert.equal(draft.title, "Instance created");
  assert.equal(draft.message, "Survival Plus was created.");
  assert.deepEqual(draft.titleTranslation, { key: "events.instanceCreated.title" });
  assert.deepEqual(draft.messageTranslation, {
    key: "events.instanceCreated.message",
    params: { instanceName: "Survival Plus" },
  });
  assert.equal(draft.severity, "success");
  assert.equal(draft.persistent, true);
});

test("notification center uses localized labels and a pure presentation adapter", () => {
  const center = readFileSync(new URL("../src/components/layout/NotificationCenter.tsx", import.meta.url), "utf8");
  assert.match(center, /useTranslation/);
  assert.match(center, /presentNotification/);
});

test("notification center claims Escape once and restores focus to its trigger", () => {
  const center = readFileSync(new URL("../src/components/layout/NotificationCenter.tsx", import.meta.url), "utf8");
  assert.match(center, /claimEscapeKeydown\(event\)/);
  assert.match(center, /restoreFocus\(triggerRef\.current\)/);
});

test("notification activation closes the panel and restores trigger focus", () => {
  const center = readFileSync(new URL("../src/components/layout/NotificationCenter.tsx", import.meta.url), "utf8");
  assert.match(center, /const activate =[\s\S]*closeAndRestoreFocus\(\);/);
});

test("notification history is loaded, mutated, and exposed from the active top bar", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const topBar = readFileSync(new URL("../src/components/layout/TopBar.tsx", import.meta.url), "utf8");

  assert.match(app, /get_notifications/);
  assert.match(app, /mark_notification_read/);
  assert.match(app, /mark_all_notifications_read/);
  assert.match(app, /dismiss_notification/);
  assert.match(app, /clear_notifications/);
  assert.match(topBar, /NotificationCenter/);
  assert.match(app, /notifications=\{notifications\}/);
});

test("notification presentation adapter is available for legacy and keyed records", async () => {
  const { presentNotification } = await import("../src/features/notifications/presentation.ts");
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("es");
  const translate = (key, params) => i18n.t(key, { ns: "notifications", ...params });
  const historical = legacyRecord(instanceCreatedNotification(instance));
  const snapshot = structuredClone(historical);

  const view = presentNotification(historical, translate);

  assert.equal(view.title, "Instancia creada");
  assert.equal(view.message, "Se creó la instancia Survival Plus.");
  assert.equal(view.actionLabel, "Ver instancia");
  assert.equal(view.translationUnavailable, false);
  assert.deepEqual(historical, snapshot);

  const unknown = legacyRecord({
    ...instanceCreatedNotification(instance),
    title: "Unknown old event",
    message: "Original text stays intact.",
    action: { label: "Old action", destination: "downloads", instanceId: null },
  });
  const unknownView = presentNotification(unknown, translate);
  assert.equal(unknownView.title, "Unknown old event");
  assert.equal(unknownView.message, "Original text stays intact.");
  assert.equal(unknownView.actionLabel, "Ver descargas");
  assert.equal(unknownView.translationUnavailable, true);
  assert.equal(translate("translationUnavailable"), "Traducción no disponible");

  const keyed = instanceCreatedNotification(instance);
  const germanTranslate = await import("../src/i18n/index.ts").then(async ({ initializeI18n, i18n }) => {
    await initializeI18n("de");
    return (key, params) => i18n.t(key, { ns: "notifications", ...params });
  });
  assert.equal(presentNotification(keyed, germanTranslate).title, "Instanz erstellt");
});

test("notification catalogues translate templates and plural time values in every supported locale", async () => {
  const { initializeI18n, i18n, SUPPORTED_LOCALES } = await import("../src/i18n/index.ts");
  const englishMessages = new Map();

  for (const locale of SUPPORTED_LOCALES) {
    await initializeI18n(locale);
    const message = i18n.t("notifications:events.updateAvailable.message", {
      contentName: "Sodium",
      version: "2",
    });
    const relativeTime = i18n.t("notifications:time.minutesAgo", { count: 2 });
    const unresolved = i18n.t("notifications:unresolved", { count: 22 });

    assert.match(message, /Sodium/);
    assert.match(message, /2/);
    assert.match(relativeTime, /2/);
    assert.match(unresolved, /22/);
    assert.doesNotMatch(message, /events\.updateAvailable|{{contentName}}/);
    assert.doesNotMatch(relativeTime, /time\.minutesAgo|{{count}}/);
    englishMessages.set(locale, message);
  }

  for (const locale of SUPPORTED_LOCALES.filter((value) => value !== "en")) {
    assert.notEqual(englishMessages.get(locale), englishMessages.get("en"), `${locale} must not silently use English fallback`);
  }
});

test("legacy adapter recognizes only reviewed notification factory templates", async () => {
  const { presentNotification } = await import("../src/features/notifications/presentation.ts");
  const { initializeI18n, i18n } = await import("../src/i18n/index.ts");
  await initializeI18n("en");
  const translate = (key, params) => i18n.t(key, { ns: "notifications", ...params });
  const fixtures = [
    instanceCreatedNotification(instance),
    instanceImportedNotification(instance),
    instanceRepairedNotification(instance),
    instanceExportedNotification(instance),
    installationCompletedNotification(instance),
    installationFailedNotification(instance),
    installationFailedNotification(null),
    downloadCancelledNotification(instance),
    downloadCancelledNotification(null),
    contentInstalledNotification(instance, "Sodium", "project-1"),
    contentInstallFailedNotification(instance, "Sodium", "project-1"),
    contentInstallFailedNotification(null, "Sodium", "project-1"),
    updateAvailableNotification(instance, "project-1", "record-1", "Sodium", "2"),
    contentUpdatedNotification(instance, "Sodium", "record-1", "3"),
    updateFailedNotification(instance, "Sodium", "record-1"),
    updatesCompletedNotification(instance, 5, 1),
    updatesCompletedNotification(instance, 3, 0),
    launchFailedNotification(instance, "java"),
    launchFailedNotification(instance),
    downloadFailedNotification("modrinth", instance),
    downloadFailedNotification("minecraft", instance),
  ];

  for (const [index, fixture] of fixtures.entries()) {
    assert.equal(presentNotification(legacyRecord(fixture, `known-${index}`), translate).translationUnavailable, false);
  }
  assert.equal(
    presentNotification(legacyRecord(launchFailedNotification(instance, "Custom English diagnostic")), translate).translationUnavailable,
    true,
  );
});

test("toast entries can render live locale-bound keys with interpolation", () => {
  const toast = readFileSync(new URL("../src/components/ui/Toast.tsx", import.meta.url), "utf8");
  assert.match(toast, /translation\?:\s*\{\s*namespace:\s*string;\s*key:\s*string;\s*values\?:/);
  assert.match(toast, /useTranslation/);
  assert.match(toast, /t\(`\$\{toast\.translation\.namespace\}:\$\{toast\.translation\.key\}`/);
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

test("loading persisted history preserves newer in-memory notifications and read state", async () => {
  const { mergeNotifications } = await import("../src/features/notifications/store.ts");
  assert.equal(typeof mergeNotifications, "function");
  const current = [
    record("created-during-load", false, { timestamp: 200 }),
    record("same-record", true, { timestamp: 100 }),
  ];
  const persisted = [
    record("same-record", false, { timestamp: 100 }),
    record("older", false, { timestamp: 50 }),
  ];

  const merged = mergeNotifications(current, persisted);

  assert.deepEqual(merged.map((notification) => notification.id), ["created-during-load", "same-record", "older"]);
  assert.equal(merged[1].read, true);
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

test("notification grouping and relative-time states use locale-neutral keys", () => {
  const now = new Date(2026, 9, 3, 12).getTime();
  const nowSeconds = Math.floor(now / 1000);
  const todaySeconds = Math.floor(new Date(2026, 9, 3, 8).getTime() / 1000);
  const earlierSeconds = Math.floor(new Date(2026, 9, 2, 23).getTime() / 1000);
  assert.equal(notificationGroup(nowSeconds, now), "now");
  assert.equal(notificationGroup(todaySeconds, now), "today");
  assert.equal(notificationGroup(earlierSeconds, now), "earlier");
  assert.deepEqual(relativeNotificationTime(nowSeconds, now), { key: "time.justNow" });
});

test("notification content stays plain text and never evaluates remote markup", () => {
  const draft = contentInstalledNotification(instance, "<img src=x onerror=alert(1)>", "project-1");
  assert.equal(draft.message, "<img src=x onerror=alert(1)> was installed in Survival Plus.");
  assert.equal(typeof draft.message, "string");
});
