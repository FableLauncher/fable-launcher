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

export type NavKey = "home" | "instances" | "browse" | "servers" | "skins" | "downloads" | "settings";

interface SidebarProps {
  active: NavKey;
  onNavigate: (page: NavKey) => void;
  installationQueueCount?: number;
}

const navItems = [
  { key: "home" as const, label: "Home", icon: House },
  { key: "instances" as const, label: "Library", icon: FolderKanban },
  { key: "browse" as const, label: "Browse", icon: Compass },
  { key: "skins" as const, label: "Skins", icon: Shirt },
  { key: "downloads" as const, label: "Downloads", icon: Download },
];

export function Sidebar({ active, onNavigate, installationQueueCount = 0 }: SidebarProps) {
  return (
    <aside className="sidebar" aria-label="Primary navigation">
      <nav className="sidebar-nav" aria-label="Main navigation">
        {navItems.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            type="button"
            className={`nav-button ${active === key ? "active" : ""}`.trim()}
            onClick={() => onNavigate(key)}
            aria-label={key === "downloads" && installationQueueCount ? `${label}, ${installationQueueCount} active` : label}
            data-tooltip={label}
            aria-current={active === key ? "page" : undefined}
          >
            <Icon size={20} />
            {key === "downloads" && installationQueueCount > 0 ? <span className="installation-queue-badge">{installationQueueCount}</span> : null}
          </button>
        ))}
      </nav>

      <div className="sidebar-divider" aria-hidden="true" />
      <div className="sidebar-spacer" aria-hidden="true" />
      <button
        type="button"
        className={`nav-button ${active === "settings" ? "active" : ""}`.trim()}
        onClick={() => onNavigate("settings")}
        aria-label="Settings"
        data-tooltip="Settings"
        aria-current={active === "settings" ? "page" : undefined}
      >
        <Settings size={20} />
      </button>
    </aside>
  );
}
