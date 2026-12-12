// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

interface ComingSoonPanelProps {
  icon: LucideIcon;
  title: string;
  description: string;
}

export function ComingSoonPanel({ icon: Icon, title, description }: ComingSoonPanelProps) {
  const { t } = useTranslation("common");
  return (
    <section className="feature-coming-soon" aria-label={t("comingSoon.aria", { title })}>
      <span className="feature-coming-soon-icon" aria-hidden="true"><Icon size={22} strokeWidth={1.7} /></span>
      <div>
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
    </section>
  );
}