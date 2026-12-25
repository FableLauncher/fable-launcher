// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { ArrowDownToLine, ChevronDown, Maximize2, Minimize2, Minus, X } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import fableLogoUrl from "../../assets/fable-logo.jpeg";
import type { Account } from "../../types/instance";
import { AppVersionLabel } from "./AppVersionLabel";
import { AccountPopover } from "./AccountPopover";
import { ProfileAvatar } from "./ProfileAvatar";
import { NotificationCenter } from "./NotificationCenter";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import type { LauncherNotification } from "../../features/notifications/model";

interface TopBarProps {
  pageTitle: string;
  updateAvailable?: boolean;
  updateBusy?: boolean;
  updateStatus?: string;
  onInstallUpdate?: () => void;
  activeProfile: Account | null;
  avatarRefreshKey: number;
  accounts: Account[];
  activeAccountId: string | null;
  onSelectAccount: (action: string) => void;
  onRemoveAccount: (accountId: string) => void;
  onAddAccount: () => void;
  notifications: LauncherNotification[];
  notificationStoreError: boolean;
  onMarkNotificationRead: (id: string) => void;
  onMarkAllNotificationsRead: () => void;
  onDismissNotification: (id: string) => void;
  onClearNotifications: () => void;
  onActivateNotification: (notification: LauncherNotification) => void;
  onProfileLimitReached?: () => void;
}

export function TopBar({
  pageTitle,
  updateAvailable = false,
  updateBusy = false,
  updateStatus,
  onInstallUpdate,
  activeProfile,
  avatarRefreshKey,
  accounts,
  activeAccountId,
  onSelectAccount,
  onRemoveAccount,
  onAddAccount,
  notifications,
  notificationStoreError,
  onMarkNotificationRead,
  onMarkAllNotificationsRead,
  onDismissNotification,
  onClearNotifications,
  onActivateNotification,
  onProfileLimitReached,
}: TopBarProps) {
  const { t } = useTranslation("common");
  const currentPageLabel = pageTitle || t("navigation:items.home");
  const noAccountLabel = t("topBar.noAccount");
  const [isMaximized, setIsMaximized] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [reportBugOpen, setReportBugOpen] = useState(false);
  const profileButtonRef = useRef<HTMLButtonElement>(null);
  const profileName = activeProfile?.accountType === "microsoft"
    ? activeProfile.minecraftProfile?.name ?? activeProfile.displayName
    : activeProfile?.username;

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void getCurrentWindow().isMaximized()
      .then((maximized) => { if (active) setIsMaximized(maximized); })
      .catch((error: unknown) => console.error("Unable to read window state", error));
    return () => { active = false; };
  }, []);

    const startWindowDrag = (event: MouseEvent<HTMLDivElement>) => {
      if (!isTauri() || event.button !== 0) return;
      const appWindow = getCurrentWindow();
      void appWindow.startDragging()
        .catch((error: unknown) => console.error("Unable to drag window", error));
    };

    const minimizeWindow = () => {
      if (!isTauri()) return;
      const appWindow = getCurrentWindow();
      console.info("Main window control clicked.", { action: "minimize", windowLabel: appWindow.label });
      void appWindow.minimize()
        .then(() => console.info("Main window operation completed.", { action: "minimize", windowLabel: appWindow.label }))
        .catch((error: unknown) => console.error("Unable to minimize window", error));
    };

    const toggleWindowMaximize = async () => {
      if (!isTauri()) return;
      const appWindow = getCurrentWindow();
      console.info("Main window control clicked.", { action: "toggle-maximize", windowLabel: appWindow.label });
      try {
        await appWindow.toggleMaximize();
        setIsMaximized(await appWindow.isMaximized());
        console.info("Main window operation completed.", { action: "toggle-maximize", windowLabel: appWindow.label });
      } catch (error) {
        console.error("Unable to toggle window maximize state", error);
      }
    };

    const closeWindow = () => {
      if (!isTauri()) return;
      const appWindow = getCurrentWindow();
      console.info("Main window control clicked.", { action: "close", windowLabel: appWindow.label });
      void appWindow.close()
        .catch((error: unknown) => console.error("Unable to close window", error));
    };

    const openDiscordInvite = () => {
      void openUrl("https://discord.gg/Y8EMzETV2U")
        .catch((error: unknown) => console.error("Unable to open the Fable Launcher Discord invite", error));
    };

  return (
    <>
    <header className="topbar" aria-label={t("topBar.toolbar", { page: currentPageLabel })}>
      <div className="topbar-left" aria-label={t("topBar.branding", { page: currentPageLabel })}>
        <span className="topbar-logo" aria-hidden="true"><img src={fableLogoUrl} alt="" /></span>
        <span className="topbar-brand-name">Fable Launcher</span>
        <AppVersionLabel className="topbar-version" prefix="v" />
      </div>

      <div className="topbar-drag-region" aria-hidden="true" data-tauri-drag-region onMouseDown={startWindowDrag} onDoubleClick={() => void toggleWindowMaximize()} />

      <div className="topbar-actions">
        <button
          ref={profileButtonRef}
          type="button"
          className={`topbar-account-selector ${accountOpen ? "open" : ""}`.trim()}
          aria-label={t("topBar.account", { name: profileName ?? noAccountLabel })}
          aria-haspopup="dialog"
          aria-expanded={accountOpen}
          aria-controls="account-popover"
          onClick={() => setAccountOpen((current) => !current)}
        >
          <ProfileAvatar account={activeProfile} refreshKey={avatarRefreshKey} />
          <span className="topbar-account-copy">
            <strong>{profileName ?? noAccountLabel}</strong>
            <span className="topbar-account-secondary">
              <span className="topbar-account-type">{activeProfile?.accountType === "microsoft" ? t("topBar.microsoftAccount") : activeProfile ? t("topBar.offlineAccount") : t("topBar.addAccountPrompt")}</span>
            </span>
          </span>
          <span className="topbar-account-indicator" aria-hidden="true"><ChevronDown className={`topbar-account-chevron${accountOpen ? " open" : ""}`} size={15} /></span>
        </button>
        <AccountPopover
          open={accountOpen}
          accounts={accounts}
          activeAccountId={activeAccountId}
          avatarRefreshKey={avatarRefreshKey}
          triggerRef={profileButtonRef}
          onClose={() => setAccountOpen(false)}
          onSelectAccount={onSelectAccount}
          onRemoveAccount={(accountId) => { setAccountOpen(false); onRemoveAccount(accountId); }}
          onAddAccount={() => { setAccountOpen(false); onAddAccount(); }}
          onProfileLimitReached={onProfileLimitReached}
        />
        <NotificationCenter
          notifications={notifications}
          storageError={notificationStoreError}
          onMarkRead={onMarkNotificationRead}
          onMarkAllRead={onMarkAllNotificationsRead}
          onDismiss={onDismissNotification}
          onClear={onClearNotifications}
          onActivate={onActivateNotification}
        />
        <button
          type="button"
          className="topbar-discord-button"
          aria-label={t("topBar.joinOurDiscord")}
          onClick={openDiscordInvite}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path fill="currentColor" d="M20.317 4.3698a19.7913 19.7913 0 0 0-4.8851-1.5152.0741.0741 0 0 0-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 0 0-.0785-.037A19.7363 19.7363 0 0 0 3.677 4.3698a.0699.0699 0 0 0-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 0 0 .0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 0 0 .0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 0 0-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 0 1-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 0 1 .0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 0 1 .0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 0 1-.0066.1276 12.2986 12.2986 0 0 1-1.873.8914.0766.0766 0 0 0-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 0 0 .0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 0 0 .0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 0 0-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z" />
          </svg>
        </button>
        <Button type="button" className="topbar-report-bug-button" onClick={() => setReportBugOpen(true)}>{t("topBar.reportBug")}</Button>
        <div className="window-controls" role="group" aria-label={t("topBar.windowControls")}>
          {updateAvailable ? (
            <button
              type="button"
              className="window-button update"
              aria-label={updateBusy ? t(updateStatus === "downloading" ? "topBar.downloadingUpdate" : "topBar.installingUpdate") : t("topBar.installUpdate")}
              title={updateBusy ? t(updateStatus === "downloading" ? "topBar.downloadingUpdate" : "topBar.installingUpdate") : t("topBar.installUpdate")}
              onClick={onInstallUpdate}
              disabled={updateBusy}
            >
              <ArrowDownToLine size={14} />
              <span>{updateBusy ? (updateStatus === "downloading" ? t("topBar.downloading") : t("topBar.installing")) : t("topBar.update")}</span>
            </button>
          ) : null}
          <button type="button" className="window-button" aria-label={t("topBar.minimize")} title={t("topBar.minimize")} onClick={minimizeWindow}><Minus size={14} /></button>
          <button type="button" className="window-button" aria-label={isMaximized ? t("topBar.restore") : t("topBar.maximize")} title={isMaximized ? t("topBar.restore") : t("topBar.maximize")} onClick={() => void toggleWindowMaximize()}>
            {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button type="button" className="window-button close" aria-label={t("topBar.close")} title={t("topBar.close")} onClick={closeWindow}><X size={14} /></button>
        </div>

      </div>
    </header>
    <Modal isOpen={reportBugOpen} title={t("topBar.bugReportTitle")} onClose={() => setReportBugOpen(false)} className="report-bug-modal">
      <p>{t("topBar.bugReportBody")}</p>
      <div className="modal-actions">
        <Button type="button" variant="ghost" onClick={() => setReportBugOpen(false)}>{t("topBar.close")}</Button>
        <Button
          type="button"
          onClick={() => {
            void openUrl("https://discord.gg/Y8EMzETV2U")
              .then(() => setReportBugOpen(false))
              .catch((error: unknown) => console.error("Unable to open the Fable Launcher Discord invite", error));
          }}
        >
          {t("topBar.joinDiscordCta")}
        </Button>
      </div>
    </Modal>
    </>
  );
}
