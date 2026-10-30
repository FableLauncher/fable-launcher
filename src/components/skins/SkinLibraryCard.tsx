import type { MouseEvent as ReactMouseEvent } from "react";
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
  return (
    <article className={`skin-card${selected ? " selected" : ""}`}>
      <button
        type="button"
        className="skin-card-select"
        onClick={onSelect}
        aria-pressed={selected}
        aria-label={selectLabel}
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
        {active ? <span className="skin-card-selected"><Check size={13} /> Active on account</span> : null}
        {selected ? <span className="skin-card-selected"><Check size={13} /> Selected</span> : null}
      </button>
      {onMenuToggle ? (
        <button
          type="button"
          className="skin-card-menu-trigger"
          aria-label={`Actions for ${name}`}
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
