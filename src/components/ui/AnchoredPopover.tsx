import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

interface AnchoredPopoverProps {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  className?: string;
  align?: "start" | "end";
  children: ReactNode;
}

export function AnchoredPopover({ anchorRef, open, onClose, className = "", align = "start", children }: AnchoredPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const [position, setPosition] = useState({ left: 8, top: 8, maxHeight: 400 });
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const anchor = anchorRef.current?.getBoundingClientRect();
      const popover = popoverRef.current;
      if (!anchor || !popover) return;
      const margin = 8;
      const width = popover.offsetWidth;
      const height = Math.min(popover.scrollHeight, window.innerHeight - margin * 2);
      const below = window.innerHeight - anchor.bottom - margin;
      const top = below >= height + 6 || anchor.top < height + margin + 6
        ? Math.min(anchor.bottom + 6, window.innerHeight - height - margin)
        : Math.max(margin, anchor.top - height - 6);
      const desiredLeft = align === "end" ? anchor.right - width : anchor.left;
      const nextPosition = {
        left: Math.max(margin, Math.min(desiredLeft, window.innerWidth - width - margin)),
        top,
        maxHeight: window.innerHeight - margin * 2,
      };
      setPosition((current) => current.left === nextPosition.left && current.top === nextPosition.top && current.maxHeight === nextPosition.maxHeight ? current : nextPosition);
    };
    updatePosition();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updatePosition);
    if (popoverRef.current) observer?.observe(popoverRef.current);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (anchorRef.current?.contains(event.target) || popoverRef.current?.contains(event.target)) return;
      onCloseRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [align, anchorRef, open]);

  if (!open) return null;
  return createPortal(
    <div
      ref={popoverRef}
      className={`anchored-popover ${className}`.trim()}
      style={{ left: position.left, top: position.top, maxHeight: position.maxHeight }}
    >
      {children}
    </div>,
    document.body,
  );
}