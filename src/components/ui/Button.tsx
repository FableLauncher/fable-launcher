// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  icon?: ReactNode;
  iconOnly?: boolean;
  isLoading?: boolean;
}

export function Button({
  variant = "primary",
  icon,
  iconOnly = false,
  isLoading = false,
  children,
  className = "",
  disabled,
  ...props
}: ButtonProps) {
  return (
    <button
      className={`button button-${variant}${iconOnly ? " button-icon-only" : ""}${isLoading ? " is-loading" : ""} ${className}`.trim()}
      disabled={disabled || isLoading}
      aria-busy={isLoading || undefined}
      {...props}
    >
      {isLoading ? <span className="button-spinner" aria-hidden="true" /> : icon ? <span className="button-icon">{icon}</span> : null}
      {children}
    </button>
  );
}
