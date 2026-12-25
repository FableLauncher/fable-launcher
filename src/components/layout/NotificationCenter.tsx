// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bell, Check, CheckCheck, CircleAlert, CircleCheck, CircleX, Info, Trash2, X } from "lucide-react";
import type { LauncherNotification, NotificationGroupKey } from "../../features/notifications/model";
import { notificationGroup, relativeNotificationTime } from "../../features/notifications/model";
import { unreadBadgeLabel, unreadNotificationCount } from "../../features/notifications/store";
import { presentNotification } from "../../features/notifications/presentation";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import { claimEscapeKeydown, restoreFocus } from "../ui/escape";

interface NotificationCenterProps {
  notifications: LauncherNotification[];
  storageError?: boolean;
  onMarkRead: (id: string) => void;
  onMarkAllRead: () => void;
  onDismiss: (id: string) => void;
  onClear: () => void;
  onActivate: (notification: LauncherNotification) => void;
}

const groupNames: NotificationGroupKey[] = ["now", "today", "earlier"];

function NotificationIcon({ severity }: { severity: LauncherNotification["severity"] }) {
  if (severity === "success") return <CircleCheck size={16} />;
  if (severity === "warning") return <CircleAlert size={16} />;
  if (severity === "error") return <CircleX size={16} />;
  return <Info size={16} />;
}

function timestampIso(timestamp: number) {
  const date = new Date(timestamp * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function NotificationCenter({ notifications, storageError = false, onMarkRead, onMarkAllRead, onDismiss, onClear, onActivate }: NotificationCenterProps) {
  const { t, i18n } = useTranslation("notifications");
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelPresence = useMotionPresence(open, "fast");
  const unreadCount = unreadNotificationCount(notifications);
  const rawBadgeLabel = unreadBadgeLabel(unreadCount);
  const numberFormatter = new Intl.NumberFormat(i18n.resolvedLanguage ?? i18n.language);
  const badgeLabel = rawBadgeLabel === "9+"
    ? t("controls.badgeOverflow", { count: numberFormatter.format(9) })
    : rawBadgeLabel ? numberFormatter.format(Number(rawBadgeLabel)) : null;
  const now = Date.now();
  const presentedNotifications = notifications.map((notification) => ({
    notification,
    presentation: presentNotification(notification, (key, params) => t(key, params ?? {})),
  }));
  const unresolvedCount = presentedNotifications.filter(({ presentation }) => presentation.translationUnavailable).length;

  const closeAndRestoreFocus = useCallback(() => {
    setOpen(false);
    restoreFocus(triggerRef.current);
  }, []);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!claimEscapeKeydown(event)) return;
      closeAndRestoreFocus();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [closeAndRestoreFocus, open]);

  const activate = (notification: LauncherNotification) => {
    if (!notification.read) onMarkRead(notification.id);
    if (notification.action || notification.instanceId) onActivate(notification);
    closeAndRestoreFocus();
  };

  return (
    <div className="notification-center" ref={root}>
      <button
        ref={triggerRef}
        type="button"
        className="notification-center-trigger"
        aria-label={unreadCount ? t("controls.triggerUnread", { count: unreadCount }) : t("controls.trigger")}
        data-tooltip={t("controls.trigger")}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="notification-center-panel"
        onClick={() => setOpen((current) => !current)}
      >
        <Bell size={17} />
        {badgeLabel ? <span className="notification-badge">{badgeLabel}</span> : null}
      </button>
      {panelPresence.isPresent ? <section
        className="notification-panel fable-motion-presence fable-motion-menu"
        id="notification-center-panel"
        data-motion-phase={panelPresence.phase}
        aria-hidden={panelPresence.isInert || undefined}
        inert={panelPresence.isInert}
        role="dialog"
        aria-label={t("controls.title")}
      >
        <header className="notification-panel-header">
          <div>
            <h2>{t("controls.title")}</h2>
            <span>{unreadCount ? t("controls.unread", { count: unreadCount }) : t("controls.caughtUp")}</span>
            {unresolvedCount ? <span>{t("unresolved", { count: unresolvedCount })}</span> : null}
          </div>
          <button type="button" className="notification-icon-button" onClick={closeAndRestoreFocus} aria-label={t("controls.close")}><X size={16} /></button>
        </header>
        {storageError ? <p className="notification-entry-context" role="alert">{t("controls.storageError")}</p> : null}
        <div className="notification-panel-tools">
          <button type="button" onClick={onMarkAllRead} disabled={!unreadCount}><CheckCheck size={14} />{t("controls.markAllRead")}</button>
          <button type="button" onClick={onClear} disabled={!notifications.length}><Trash2 size={14} />{t("controls.clearAll")}</button>
        </div>
        <div className="notification-list" aria-live="polite">
          {!notifications.length ? <div className="notification-empty"><Bell size={18} /><strong>{t("controls.noNotifications")}</strong><span>{t("controls.emptyMessage")}</span></div> : groupNames.map((groupName) => {
            const grouped = presentedNotifications.filter(({ notification }) => notificationGroup(notification.timestamp, now) === groupName);
            if (!grouped.length) return null;
            return <section className="notification-group" key={groupName} aria-label={t(`groups.${groupName}`)}>
              <h3>{t(`groups.${groupName}`)}</h3>
              {grouped.map(({ notification, presentation }) => {
                const relativeTime = relativeNotificationTime(notification.timestamp, now);
                return <article className={`notification-entry ${notification.read ? "read" : "unread"}`} key={notification.id}>
                <span className={`notification-entry-icon ${notification.severity}`} aria-hidden="true"><NotificationIcon severity={notification.severity} /></span>
                <button
                  type="button"
                  className="notification-entry-main"
                  onClick={() => activate(notification)}
                  aria-label={t(notification.read ? "accessibility.viewEntry" : "accessibility.markAndViewEntry", { title: presentation.title })}
                >
                  <span className="notification-entry-heading">
                    {presentation.title}
                    {!notification.read ? <i aria-label={t("controls.unreadIndicator")} /> : null}
                  </span>
                  {presentation.translationUnavailable
                    ? <span className="notification-entry-context">{t("translationUnavailable")}</span>
                    : null}
                  <span className="notification-entry-message">{presentation.message}</span>
                  {notification.instanceName ? <span className="notification-entry-context">{notification.instanceName}</span> : null}
                  <time dateTime={timestampIso(notification.timestamp)}>{t(relativeTime.key, relativeTime.params ?? {})}</time>
                </button>
                <div className="notification-entry-actions">
                  {notification.action ? <button type="button" onClick={() => activate(notification)}>{presentation.actionLabel}</button> : null}
                  {!notification.read ? <button type="button" className="notification-icon-button" onClick={() => onMarkRead(notification.id)} aria-label={t("controls.markAsRead")}><Check size={14} /></button> : null}
                  <button type="button" className="notification-icon-button" onClick={() => onDismiss(notification.id)} aria-label={t("controls.dismiss")}><X size={14} /></button>
                </div>
              </article>;
              })}
            </section>;
          })}
        </div>
      </section> : null}
    </div>
  );
}
