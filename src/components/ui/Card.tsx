// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent, ReactNode } from "react";

interface CardProps {
  children: ReactNode;
  className?: string;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
}

export function Card({ children, className = "", onClick }: CardProps) {
  return (
    <div
      className={`card ${className}`.trim()}
      onClick={onClick}
    >
      {children}
    </div>
  );
}
