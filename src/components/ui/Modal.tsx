// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "./Button";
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
  const presence = useMotionPresence(isOpen, "fast");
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
        className={`modal fable-motion-dialog ${className}`.trim()}
        data-motion-phase={presence.phase}
        role="dialog"
        aria-modal="true"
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
