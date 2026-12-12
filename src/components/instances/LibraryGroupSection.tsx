// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, ChevronUp, Pencil, Trash2, UserPlus } from "lucide-react";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import { AnchoredPopover } from "../ui/AnchoredPopover";
import type { Instance, InstanceOrganization, LibraryGroup } from "../../types/instance";

interface LibraryGroupSectionProps {
  group: LibraryGroup | null;
  count: number;
  allInstances: Instance[];
  organization: Record<string, InstanceOrganization>;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMove?: (direction: -1 | 1) => void;
  onRename?: () => void;
  onDelete?: () => void;
  onMembershipChange?: (instanceId: string, groupId: string, included: boolean) => void;
  children: ReactNode;
}

export function LibraryGroupSection({
  group,
  count,
  allInstances,
  organization,
  canMoveUp = false,
  canMoveDown = false,
  onMove,
  onRename,
  onDelete,
  onMembershipChange,
  children,
}: LibraryGroupSectionProps) {
  const { t } = useTranslation("instances");
  const [expanded, setExpanded] = useState(true);
  const contentPresence = useMotionPresence(expanded, "normal");
  const [addOpen, setAddOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const isUngrouped = group === null;
  const groupId = group?.id ?? "";

  return (
    <section className={`library-group-section ${isUngrouped ? "ungrouped" : ""}`}>
      <header className="library-section-header">
        <button type="button" className="library-group-collapse" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
          <span>{group?.name ?? t("library.ungrouped")}</span>
          <span className="library-group-count">{count}</span>
        </button>
        {!isUngrouped ? <div className="library-section-actions">
          <button type="button" className="library-group-action" aria-label={t("library.moveUpAria", { name: group.name })} title={t("library.moveUp")} disabled={!canMoveUp} onClick={() => onMove?.(-1)}><ChevronUp size={17} /></button>
          <button type="button" className="library-group-action" aria-label={t("library.moveDownAria", { name: group.name })} title={t("library.moveDown")} disabled={!canMoveDown} onClick={() => onMove?.(1)}><ChevronDown size={17} /></button>
          <button type="button" className="library-group-action" aria-label={t("library.renameAria", { name: group.name })} title={t("library.renameGroup")} onClick={onRename}><Pencil size={16} /></button>
          <button ref={addButtonRef} type="button" className="library-group-action" aria-label={t("library.addInstanceAria", { name: group.name })} title={t("library.addInstance")} aria-expanded={addOpen} onClick={() => setAddOpen((value) => !value)}><UserPlus size={16} /></button>
          <button type="button" className="library-group-action danger" aria-label={t("library.deleteAria", { name: group.name })} title={t("library.deleteGroup")} onClick={onDelete}><Trash2 size={16} /></button>
          <AnchoredPopover anchorRef={addButtonRef} open={addOpen} onClose={() => setAddOpen(false)} align="end" className="library-group-membership-popover">
            <div className="library-popover-heading">{t("library.instancesIn", { name: group.name })}</div>
            {allInstances.length ? allInstances.map((instance) => {
              const metadata = organization[instance.id];
              const ids = metadata?.groupIds ?? (metadata?.groupId ? [metadata.groupId] : []);
              const included = ids.includes(groupId);
              return <button key={instance.id} type="button" className="library-group-membership-option" role="menuitemcheckbox" aria-checked={included} onClick={(event) => { event.stopPropagation(); onMembershipChange?.(instance.id, groupId, !included); }}>
                <span className={`library-check ${included ? "checked" : ""}`}>{included ? <span aria-hidden="true">✓</span> : null}</span>
                <span>{instance.name}</span>
              </button>;
            }) : <p className="library-popover-note">{t("library.noInstancesAvailable")}</p>}
          </AnchoredPopover>
        </div> : null}
      </header>
      {contentPresence.isPresent ? <div className="library-group-content fable-motion-presence fable-motion-expandable" data-motion-phase={contentPresence.phase} aria-hidden={contentPresence.isInert || undefined} inert={contentPresence.isInert}>{count ? children : <p className="library-group-empty">{t("library.empty.groupTitle")}</p>}</div> : null}
    </section>
  );
}
