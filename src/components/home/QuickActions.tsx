// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { ChevronRight, type LucideIcon } from "lucide-react";

interface QuickActionItem {
  id: string;
  title: string;
  description: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}

interface QuickActionsProps {
  actions: QuickActionItem[];
}

export function QuickActions({ actions }: QuickActionsProps) {
  return (
    <div className="quick-actions-grid">
      {actions.map(({ id, title, description, icon: Icon, onClick, disabled = false }) => (
        <button key={id} type="button" className="quick-action-card" onClick={onClick} disabled={disabled}>
          <div className="action-icon-wrap">
            <Icon size={18} />
          </div>
          <div className="action-copy">
            <strong>{title}</strong>
            <span>{description}</span>
          </div>
          <ChevronRight className="quick-action-chevron" size={17} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
