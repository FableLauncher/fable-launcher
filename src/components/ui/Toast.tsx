// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, CircleX, Info, X } from "lucide-react";
import type { NotificationSeverity } from "../../features/notifications/model";

export interface ToastItem {
  id: number;
  message: string;
  title?: string;
  severity?: NotificationSeverity;
  duration?: number;
}

interface ToastProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

function ToastIndicator({ severity }: { severity: NotificationSeverity | undefined }) {
  const Icon = severity === "success" ? CircleCheck
    : severity === "warning" ? CircleAlert
      : severity === "error" ? CircleX : Info;
  return <Icon size={16} />;
}

export function Toast({ toasts, onDismiss }: ToastProps) {
  return <div className="toast-stack" aria-live="polite" aria-atomic="false">
    {toasts.map((toast) => <ToastCard key={toast.id} toast={toast} onDismiss={onDismiss} />)}
  </div>;
}

function ToastCard({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  const [closing, setClosing] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    const timer = window.setTimeout(() => setClosing(true), toast.duration ?? 4500);
    return () => window.clearTimeout(timer);
  }, [toast.id, toast.duration]);

  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => onDismissRef.current(toast.id), 170);
    return () => window.clearTimeout(timer);
  }, [closing, toast.id]);

  return <div className={`toast-item ${toast.severity ?? "info"} ${closing ? "closing" : ""}`} role={toast.severity === "error" ? "alert" : "status"}>
    <span className="toast-indicator" aria-hidden="true"><ToastIndicator severity={toast.severity} /></span>
    <div className="toast-copy"><strong>{toast.title ?? "Fable Launcher"}</strong><span>{toast.message}</span></div>
    <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => setClosing(true)}>
      <X size={14} />
    </button>
  </div>;
}
