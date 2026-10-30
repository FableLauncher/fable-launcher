import type { ReactNode } from "react";

export interface DropdownItem {
  label: string;
  value: string;
  description?: string;
  icon?: ReactNode;
}

interface DropdownProps {
  isOpen: boolean;
  items: DropdownItem[];
  onSelect: (value: string) => void;
  onClose?: () => void;
}

export function Dropdown({ isOpen, items, onSelect, onClose }: DropdownProps) {
  if (!isOpen) {
    return null;
  }

  return (
    <div className="dropdown-menu" role="menu" aria-label="Account menu">
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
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
    </div>
  );
}
