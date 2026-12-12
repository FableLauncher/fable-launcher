// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { Check, MoreVertical } from "lucide-react";
import type { SkinModel } from "../../features/skins/model";
import { SkinThumbnail } from "./SkinThumbnail";

interface SkinLibraryCardProps {
  name: string;
  model: SkinModel;
  label: string;
  selectLabel: string;
  selected: boolean;
  active?: boolean;
  onSelect: () => void;
  accountId?: string;
  skinId?: string;
  textureDataUrl?: string | null;
  fallbackDataUrl?: string;
  onMenuToggle?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  menuExpanded?: boolean;
}

export function SkinLibraryCard({
  name,
  model,
  label,
  selectLabel,
  selected,
  active = false,
  onSelect,
  accountId,
  skinId,
  textureDataUrl,
  fallbackDataUrl,
  onMenuToggle,
  menuExpanded = false,
}: SkinLibraryCardProps) {
  const { t } = useTranslation("accounts");
  const stateLabel = active ? t("skins.card.active") : selected ? t("skins.card.selected") : "";
  const ariaLabel = t("skins.card.aria", { selectLabel, stateText: stateLabel ? `. ${stateLabel}.` : "" });
  const titleLabel = t("skins.card.title", { name, stateText: stateLabel ? ` · ${stateLabel}` : "" });
  return (
    <article className={`skin-card${selected && !active ? " selected" : ""}${onMenuToggle ? " has-menu" : ""}`} data-active={active || undefined}>
      <button
        type="button"
        className="skin-card-select"
        onClick={onSelect}
        aria-pressed={selected}
        aria-label={ariaLabel}
        title={titleLabel}
      >
        <span className="skin-card-image">
          <SkinThumbnail
            accountId={accountId}
            skinId={skinId}
            textureDataUrl={textureDataUrl}
            model={model}
            fallbackDataUrl={fallbackDataUrl}
            label={label}
          />
        </span>
        <span className="skin-card-name">{name}</span>
      </button>
      {active ? <span className="skin-card-applied" aria-hidden="true"><Check size={15} /></span> : null}
      {onMenuToggle ? (
        <button
          type="button"
          className="skin-card-menu-trigger"
          aria-label={t("skins.card.actions", { name })}
          aria-haspopup="menu"
          aria-expanded={menuExpanded}
          onClick={onMenuToggle}
        >
          <MoreVertical size={16} />
        </button>
      ) : null}
    </article>
  );
}
