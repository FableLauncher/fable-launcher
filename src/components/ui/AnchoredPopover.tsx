// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { autoUpdate, computePosition, flip, offset, shift, size } from "@floating-ui/dom";
import { useLayoutEffect, useRef, useState, type AriaRole, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import { claimEscapeKeydown, restoreFocus } from "./escape";

interface AnchoredPopoverProps {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  onEscape?: () => void;
  className?: string;
  align?: "start" | "end";
  matchAnchorWidth?: boolean;
  role?: AriaRole;
  ariaLabel?: string;
  children: ReactNode;
}

export function AnchoredPopover({ anchorRef, open, onClose, onEscape, className = "", align = "start", matchAnchorWidth = false, role, ariaLabel, children }: AnchoredPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const onEscapeRef = useRef(onEscape);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [positioned, setPositioned] = useState(false);
  const presence = useMotionPresence(open, "fast");
  onCloseRef.current = onClose;
  onEscapeRef.current = onEscape;

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const popover = popoverRef.current;
    if (!open || !presence.isPresent || !anchor || !popover) return;

    let active = true;
    setPositioned(false);
    if (!matchAnchorWidth) popover.style.removeProperty("width");
    const updatePosition = () => {
      void computePosition(anchor, popover, {
        strategy: "fixed",
        placement: align === "end" ? "bottom-end" : "bottom-start",
        middleware: [
          offset(6),
          flip({ padding: 8 }),
          shift({ padding: 8 }),
          size({
            padding: 8,
            apply({ availableHeight, availableWidth, elements, rects }) {
              elements.floating.style.maxHeight = `${Math.max(0, availableHeight)}px`;
              elements.floating.style.maxWidth = `${Math.max(0, availableWidth)}px`;
              if (matchAnchorWidth) elements.floating.style.width = `${rects.reference.width}px`;
            },
          }),
        ],
      }).then(({ x, y }) => {
        if (!active) return;
        setPosition({ left: x, top: y });
        setPositioned(true);
      });
    };
    const stopAutoUpdate = autoUpdate(anchor, popover, updatePosition);
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (anchorRef.current?.contains(event.target) || popoverRef.current?.contains(event.target)) return;
      onCloseRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const activePopovers = document.querySelectorAll<HTMLElement>(".anchored-popover:not([data-motion-phase='exiting'])");
      if (activePopovers.item(activePopovers.length - 1) !== popover) return;
      if (!claimEscapeKeydown(event)) return;
      if (onEscapeRef.current) onEscapeRef.current();
      else {
        onCloseRef.current();
        restoreFocus(anchorRef.current);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      active = false;
      stopAutoUpdate();
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [align, anchorRef, matchAnchorWidth, open, presence.isPresent]);

  if (!presence.isPresent) return null;
  return createPortal(
    <div
      ref={popoverRef}
      className={`anchored-popover fable-dropdown-surface fable-motion-presence fable-motion-menu ${className}`.trim()}
      data-motion-phase={presence.phase}
      role={role}
      aria-label={ariaLabel}
      aria-hidden={presence.isInert || !positioned || undefined}
      inert={presence.isInert || !positioned}
      style={{ left: position.left, top: position.top, visibility: positioned ? undefined : "hidden" }}
    >
      {children}
    </div>,
    document.body,
  );
}