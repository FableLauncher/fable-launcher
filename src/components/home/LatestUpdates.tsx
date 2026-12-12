// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { UpdateEntry } from "../../types/instance";
import { useTranslation } from "react-i18next";

interface LatestUpdatesProps {
  updates: UpdateEntry[];
}

export function LatestUpdates({ updates }: LatestUpdatesProps) {
  const { t } = useTranslation("common");
  return (
    <aside className="updates-panel">
      <div className="section-heading-row">
        <h3>{t("latestUpdates.title")}</h3>
      </div>

      <div className="updates-list">
        {updates.map((entry) => (
          <div key={entry.id} className="update-item">
            <div className="update-dot" aria-hidden="true" />
            <div className="update-copy">
              <strong>{t(entry.title)}</strong>
              <span>{t(entry.summary)}</span>
            </div>
            <time>{entry.date}</time>
          </div>
        ))}
      </div>
    </aside>
  );
}
