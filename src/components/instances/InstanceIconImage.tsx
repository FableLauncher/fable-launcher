// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { getInstanceIconUrl } from "../../features/instanceIcons";

interface InstanceIconImageProps {
  icon: string | null | undefined;
  fallback?: ReactNode;
  className?: string;
  onImageError?: () => void;
}

export function InstanceIconImage({ icon, fallback = null, className, onImageError }: InstanceIconImageProps) {
  const source = getInstanceIconUrl(icon);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  if (!source || source === failedSource) return <>{fallback}</>;
  return <img className={className} src={source} alt="" onError={() => { setFailedSource(source); onImageError?.(); }} />;
}