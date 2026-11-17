// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode, RefObject } from "react";
import { AnchoredPopover } from "./AnchoredPopover";

export interface DropdownItem {
  label: string;
  value: string;
  description?: string;
  icon?: ReactNode;
}

interface DropdownProps {
  anchorRef: RefObject<HTMLElement | null>;
  isOpen: boolean;
  items: DropdownItem[];
  onSelect: (value: string) => void;
  onClose?: () => void;
  ariaLabel?: string;
}

export function Dropdown({ anchorRef, isOpen, items, onSelect, onClose, ariaLabel = "Menu" }: DropdownProps) {
  return (
    <AnchoredPopover anchorRef={anchorRef} open={isOpen} onClose={() => onClose?.()} className="fable-generic-dropdown" role="menu" ariaLabel={ariaLabel}>
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          role="menuitem"
          className="dropdown-item"
          onClick={() => {
            onSelect(item.value);
            onClose?.();
          }}
        >
          <span className="dropdown-item-icon">{item.icon}</span>
          <span className="dropdown-item-text">
            <strong>{item.label}</strong>
            {item.description ? <small>{item.description}</small> : null}
          </span>
        </button>
      ))}
    </AnchoredPopover>
  );
}
