import { useId, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "./Button";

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
  const titleId = useId();
  if (!isOpen) {
    return null;
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-label={hideHeader ? title : undefined}
        aria-labelledby={hideHeader ? undefined : titleId}
        onClick={(event) => event.stopPropagation()}
      >
        {!hideHeader ? <div className="modal-header">
          <h3 id={titleId}>{titleIcon ? <span className="modal-title-icon" aria-hidden="true">{titleIcon}</span> : null}{title}</h3>
          <Button type="button" variant="ghost" icon={<X size={16} />} onClick={onClose} aria-label="Close dialog" className="modal-close" />
        </div> : null}
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
