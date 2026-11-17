// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";

interface PageContainerProps {
  children: ReactNode;
  className?: string;
}

export function PageContainer({ children, className = "" }: PageContainerProps) {
  return <div className={`page-container ${className}`.trim()}>{children}</div>;
}
