// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { UpdateEntry } from "../../types/instance";

interface LatestUpdatesProps {
  updates: UpdateEntry[];
}

export function LatestUpdates({ updates }: LatestUpdatesProps) {
  return (
    <aside className="updates-panel">
      <div className="section-heading-row">
        <h3>Latest Updates</h3>
      </div>

      <div className="updates-list">
        {updates.map((entry) => (
          <div key={entry.id} className="update-item">
            <div className="update-dot" aria-hidden="true" />
            <div className="update-copy">
              <strong>{entry.title}</strong>
              <span>{entry.summary}</span>
            </div>
            <time>{entry.date}</time>
          </div>
        ))}
      </div>
    </aside>
  );
}
