// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "./Button";
import { claimEscapeKeydown, restoreFocus } from "./escape";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import { useTranslation } from "react-i18next";

interface ModalProps {
  isOpen: boolean;
  title: string;
  titleIcon?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  className?: string;
  hideHeader?: boolean;
}

export function Modal({ isOpen, title, titleIcon, children, onClose, className = "", hideHeader = false }: ModalProps) {
  const { t } = useTranslation("common");
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const presence = useMotionPresence(isOpen, "fast");
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    if (!isOpen || !presence.isPresent) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const activeElement = document.activeElement;
    previouslyFocusedRef.current = activeElement instanceof HTMLElement && activeElement !== document.body
      ? activeElement
      : null;
    const initialFocus = dialog.querySelector<HTMLElement>(
      '[autofocus], a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]',
    ) ?? dialog;
    initialFocus.focus({ preventScroll: true });

    return () => {
      const previouslyFocused = previouslyFocusedRef.current;
      previouslyFocusedRef.current = null;
      restoreFocus(previouslyFocused);
    };
  }, [isOpen, presence.isPresent]);

  useEffect(() => {
    if (!isOpen || !presence.isPresent) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const focusableSelector = [
      'a[href]',
      'button:not(:disabled)',
      'input:not(:disabled):not([type="hidden"])',
      'select:not(:disabled)',
      'textarea:not(:disabled)',
      '[tabindex]:not([tabindex="-1"])',
      '[contenteditable="true"]',
    ].join(", ");
    const getFocusable = (root: ParentNode) => Array.from(
      root.querySelectorAll<HTMLElement>(focusableSelector),
    ).filter((element) => element.getClientRects().length > 0 && element.getAttribute("aria-hidden") !== "true");
    const isTopmostModal = () => {
      const dialogs = document.querySelectorAll<HTMLElement>(".modal-backdrop:not([aria-hidden='true']) .modal");
      return dialogs.item(dialogs.length - 1) === dialog;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;

      if (event.key === "Escape") {
        if (!(event.target instanceof Node) || !dialog.contains(event.target)) return;
        if (document.querySelector(".anchored-popover:not([data-motion-phase='exiting'])")) return;
        if (!claimEscapeKeydown(event)) return;
        onCloseRef.current();
        return;
      }

      if (event.defaultPrevented) return;
      if (event.key !== "Tab") return;

      const popovers = Array.from(document.querySelectorAll<HTMLElement>(
        ".anchored-popover:not([aria-hidden='true'])",
      ));
      const focusable = [...getFocusable(dialog), ...popovers.flatMap(getFocusable)];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeElement = document.activeElement;
      if (!first || !last) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
      } else if (event.shiftKey && (activeElement === first || !focusable.includes(activeElement as HTMLElement))) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && (activeElement === last || !focusable.includes(activeElement as HTMLElement))) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, presence.isPresent]);

  if (!presence.isPresent) return null;

  return (
    <div
      className="modal-backdrop fable-motion-presence fable-motion-backdrop"
      data-motion-phase={presence.phase}
      aria-hidden={presence.isInert || undefined}
      inert={presence.isInert}
      onClick={presence.isInert ? undefined : onClose}
    >
      <div
        ref={dialogRef}
        className={`modal fable-motion-dialog ${className}`.trim()}
        data-motion-phase={presence.phase}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={hideHeader ? title : undefined}
        aria-labelledby={hideHeader ? undefined : titleId}
        onClick={(event) => event.stopPropagation()}
      >
        {!hideHeader ? <div className="modal-header">
          <h3 id={titleId}>{titleIcon ? <span className="modal-title-icon" aria-hidden="true">{titleIcon}</span> : null}{title}</h3>
          <Button type="button" variant="ghost" icon={<X size={16} />} onClick={onClose} aria-label={t("modal.close")} className="modal-close" />
        </div> : null}
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
