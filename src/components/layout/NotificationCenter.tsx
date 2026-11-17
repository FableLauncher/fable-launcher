// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Bell, Check, CheckCheck, CircleAlert, CircleCheck, CircleX, Info, Trash2, X } from "lucide-react";
import type { LauncherNotification } from "../../features/notifications/model";
import { notificationGroup, relativeNotificationTime } from "../../features/notifications/model";
import { unreadBadgeLabel, unreadNotificationCount } from "../../features/notifications/store";
import { useMotionPresence } from "../../features/motion/useMotionPresence";

interface NotificationCenterProps {
  notifications: LauncherNotification[];
  onMarkRead: (id: string) => void;
  onMarkAllRead: () => void;
  onDismiss: (id: string) => void;
  onClear: () => void;
  onActivate: (notification: LauncherNotification) => void;
}

const groupNames = ["Now", "Today", "Earlier"] as const;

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

export function NotificationCenter({ notifications, onMarkRead, onMarkAllRead, onDismiss, onClear, onActivate }: NotificationCenterProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panelPresence = useMotionPresence(open, "fast");
  const unreadCount = unreadNotificationCount(notifications);
  const badgeLabel = unreadBadgeLabel(unreadCount);
  const now = Date.now();

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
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
  }, [open]);

  const activate = (notification: LauncherNotification) => {
    if (!notification.read) onMarkRead(notification.id);
    if (notification.action || notification.instanceId) onActivate(notification);
  };

  return (
    <div className="notification-center" ref={root}>
      <button
        type="button"
        className="notification-center-trigger"
        aria-label={unreadCount ? `Notifications, ${unreadCount} unread` : "Notifications"}
        data-tooltip="Notifications"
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
        aria-label="Notifications"
      >
        <header className="notification-panel-header">
          <div><h2>Notifications</h2><span>{unreadCount ? `${unreadCount} unread` : "All caught up"}</span></div>
          <button type="button" className="notification-icon-button" onClick={() => setOpen(false)} aria-label="Close notifications"><X size={16} /></button>
        </header>
        <div className="notification-panel-tools">
          <button type="button" onClick={onMarkAllRead} disabled={!unreadCount}><CheckCheck size={14} />Mark all as read</button>
          <button type="button" onClick={onClear} disabled={!notifications.length}><Trash2 size={14} />Clear all</button>
        </div>
        <div className="notification-list" aria-live="polite">
          {!notifications.length ? <div className="notification-empty"><Bell size={18} /><strong>No notifications</strong><span>You're all caught up.</span></div> : groupNames.map((groupName) => {
            const grouped = notifications.filter((notification) => notificationGroup(notification.timestamp, now) === groupName);
            if (!grouped.length) return null;
            return <section className="notification-group" key={groupName} aria-label={groupName}>
              <h3>{groupName}</h3>
              {grouped.map((notification) => <article className={`notification-entry ${notification.read ? "read" : "unread"}`} key={notification.id}>
                <span className={`notification-entry-icon ${notification.severity}`} aria-hidden="true"><NotificationIcon severity={notification.severity} /></span>
                <button type="button" className="notification-entry-main" onClick={() => activate(notification)} aria-label={`${notification.read ? "View" : "Mark as read and view"}: ${notification.title}`}>
                  <span className="notification-entry-heading">{notification.title}{!notification.read ? <i aria-label="Unread" /> : null}</span>
                  <span className="notification-entry-message">{notification.message}</span>
                  {notification.instanceName ? <span className="notification-entry-context">{notification.instanceName}</span> : null}
                  <time dateTime={timestampIso(notification.timestamp)}>{relativeNotificationTime(notification.timestamp, now)}</time>
                </button>
                <div className="notification-entry-actions">
                  {notification.action ? <button type="button" onClick={() => activate(notification)}>{notification.action.label}</button> : null}
                  {!notification.read ? <button type="button" className="notification-icon-button" onClick={() => onMarkRead(notification.id)} aria-label="Mark as read"><Check size={14} /></button> : null}
                  <button type="button" className="notification-icon-button" onClick={() => onDismiss(notification.id)} aria-label="Dismiss notification"><X size={14} /></button>
                </div>
              </article>)}
            </section>;
          })}
        </div>
      </section> : null}
    </div>
  );
}
