// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight, ClipboardCopy, Copy, Download, Ellipsis, FileText, FolderOpen, FolderPlus, Pencil, Trash2, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import { AnchoredPopover } from "../ui/AnchoredPopover";
import type { LibraryGroup } from "../../types/instance";

export type InstanceAction = "export" | "duplicate" | "rename" | "repair" | "delete" | "settings" | "open-folder" | "copy-path" | "edit-icon";

interface InstanceActionMenuProps {
  instanceName: string;
  disabled?: boolean;
  onAction: (action: InstanceAction) => void;
  libraryMenu?: boolean;
  groups?: LibraryGroup[];
  groupIds?: string[];
  onGroupToggle?: (groupId: string, included: boolean) => void;
}

const actionItems: { id: InstanceAction; label: string; icon: LucideIcon; danger?: boolean }[] = [
  { id: "export", label: "Export", icon: Download },
  { id: "duplicate", label: "Duplicate", icon: Copy },
  { id: "rename", label: "Rename", icon: FileText },
  { id: "repair", label: "Repair", icon: Wrench },
  { id: "delete", label: "Delete", icon: Trash2, danger: true },
] as const;

export function InstanceActionMenu({ instanceName, disabled = false, onAction, libraryMenu = false, groups = [], groupIds = [], onGroupToggle }: InstanceActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [groupSubmenuOpen, setGroupSubmenuOpen] = useState(false);
  const groupSubmenuPresence = useMotionPresence(groupSubmenuOpen, "fast");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = () => { setOpen(false); setGroupSubmenuOpen(false); };
  const closeMenuAndFocus = () => { closeMenu(); buttonRef.current?.focus(); };
  const runAction = (action: InstanceAction) => { closeMenuAndFocus(); onAction(action); };

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')?.focus();
  }, [open]);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled), button[role="menuitemcheckbox"]:not(:disabled)') ?? []);
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenuAndFocus();
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      items[event.key === "Home" ? 0 : items.length - 1].focus();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      items[(currentIndex + offset + items.length) % items.length].focus();
    }
  };

  useEffect(() => {
    if (!open) return;
    const handleOtherMenuOpen = (event: Event) => {
      const anchor = (event as CustomEvent<HTMLButtonElement | null>).detail;
      if (anchor !== buttonRef.current) closeMenu();
    };
    window.addEventListener("fable:open-instance-menu", handleOtherMenuOpen);
    return () => window.removeEventListener("fable:open-instance-menu", handleOtherMenuOpen);
  }, [open]);

  return (
    <div className="instance-more-wrap">
      <button
        ref={buttonRef}
        type="button"
        className="icon-button"
        aria-label={`More actions for ${instanceName}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          if (!open) window.dispatchEvent(new CustomEvent("fable:open-instance-menu", { detail: buttonRef.current }));
          setOpen((current) => !current);
        }}
      >
        <Ellipsis size={16} />
      </button>
      {libraryMenu ? <AnchoredPopover anchorRef={buttonRef} open={open} onClose={closeMenu} align="end" className="instance-context-popover instance-library-actions">
        <div
          ref={menuRef}
          className="instance-context-menu"
          role="menu"
          aria-label={`${instanceName} actions`}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
        >
          <button type="button" role="menuitem" onClick={() => runAction("duplicate")}><Copy size={22} />Duplicate instance</button>
          <button type="button" role="menuitem" onClick={() => runAction("open-folder")}><FolderOpen size={22} />Open folder</button>
          <button type="button" role="menuitem" onClick={() => runAction("copy-path")}><ClipboardCopy size={22} />Copy path</button>
          <button type="button" role="menuitem" className="has-submenu" onClick={() => runAction("edit-icon")}><Pencil size={22} />Edit icon<ChevronRight size={20} className="instance-context-trailing" /></button>
          <button type="button" role="menuitem" className="has-submenu" aria-expanded={groupSubmenuOpen} onClick={() => setGroupSubmenuOpen((value) => !value)}><FolderPlus size={22} />Add to group{groupSubmenuOpen ? <ChevronDown size={18} className="instance-context-trailing" /> : <ChevronRight size={18} className="instance-context-trailing" />}</button>
          {groupSubmenuPresence.isPresent ? <div className="instance-group-submenu fable-motion-presence fable-motion-expandable" data-motion-phase={groupSubmenuPresence.phase} aria-hidden={groupSubmenuPresence.isInert || undefined} inert={groupSubmenuPresence.isInert} role="group" aria-label="Add instance to group">
            {groups.length ? groups.map((group) => {
              const included = groupIds.includes(group.id);
              return <button key={group.id} type="button" role="menuitemcheckbox" aria-checked={included} className={included ? "selected" : ""} onClick={(event) => { event.stopPropagation(); onGroupToggle?.(group.id, !included); }}>
                <span className={`library-check ${included ? "checked" : ""}`}>{included ? <span aria-hidden="true">✓</span> : null}</span>{group.name}
              </button>;
            }) : <span className="instance-group-submenu-empty">No groups yet</span>}
          </div> : null}
          <div className="instance-context-divider" />
          <button type="button" role="menuitem" onClick={() => runAction("delete")}><Trash2 size={22} />Delete</button>
        </div>
      </AnchoredPopover> : <AnchoredPopover anchorRef={buttonRef} open={open} onClose={closeMenu} align="end" className="instance-actions-popover">
        <div ref={menuRef} className="instance-context-menu" role="menu" aria-label={`${instanceName} actions`} onClick={(event) => event.stopPropagation()} onKeyDown={handleMenuKeyDown}>
          {actionItems.map(({ id, label, icon: Icon, danger }) => (
            <button key={id} type="button" role="menuitem" className={danger ? "danger" : undefined} onClick={() => runAction(id)}>
              <Icon size={16} />{label}
            </button>
          ))}
        </div>
      </AnchoredPopover>}
    </div>
  );
}
