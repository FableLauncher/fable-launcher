// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import {
  Compass,
  Download,
  FolderKanban,
  House,
  Settings,
  Shirt,
} from "lucide-react";
import { useTranslation } from "react-i18next";

export type NavKey = "home" | "instances" | "browse" | "servers" | "skins" | "downloads" | "settings";

interface SidebarProps {
  active: NavKey;
  onNavigate: (page: NavKey) => void;
  installationQueueCount?: number;
}

const navItems = [
  { key: "home" as const, labelKey: "home", icon: House },
  { key: "instances" as const, labelKey: "library", icon: FolderKanban },
  { key: "browse" as const, labelKey: "browse", icon: Compass },
  { key: "skins" as const, labelKey: "skins", icon: Shirt },
  { key: "downloads" as const, labelKey: "downloads", icon: Download },
];

export function Sidebar({ active, onNavigate, installationQueueCount = 0 }: SidebarProps) {
  const { t } = useTranslation("navigation");

  return (
    <aside className="sidebar" aria-label={t("labels.primaryNavigation")}>
      <nav className="sidebar-nav" aria-label={t("labels.mainNavigation")}>
        {navItems.map(({ key, labelKey, icon: Icon }) => {
          const label = t(`items.${labelKey}`);
          return (
            <button
              key={key}
              type="button"
              className={`nav-button ${active === key ? "active" : ""}`.trim()}
              onClick={() => onNavigate(key)}
              aria-label={key === "downloads" && installationQueueCount > 0
                ? t("labels.activeQueueAccessible", { label, count: installationQueueCount })
                : label}
              data-tooltip={label}
              aria-current={active === key ? "page" : undefined}
            >
              <Icon size={20} />
              {key === "downloads" && installationQueueCount > 0 ? <span className="installation-queue-badge">{installationQueueCount}</span> : null}
            </button>
          );
        })}
        <div className="sidebar-divider" aria-hidden="true" />
        <div className="sidebar-spacer" aria-hidden="true" />
        <button
          type="button"
          className={`nav-button ${active === "settings" ? "active" : ""}`.trim()}
          onClick={() => onNavigate("settings")}
          aria-label={t("items.settings")}
          data-tooltip={t("items.settings")}
          aria-current={active === "settings" ? "page" : undefined}
        >
          <Settings size={20} />
        </button>
      </nav>
    </aside>
  );
}
