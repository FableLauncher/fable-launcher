// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import curseforgeLogo from "../../assets/providers/curseforge.svg";
import modrinthLogo from "../../assets/providers/modrinth.svg";
import type { ContentProviderId } from "../../features/content/types";
import { getNextEnabledOptionIndex } from "../ui/optionNavigation";
import { AnchoredPopover } from "../ui/AnchoredPopover";

interface ContentProviderSelectProps {
  value: ContentProviderId;
  onValueChange: (provider: ContentProviderId) => void;
}

const providers: { id: ContentProviderId; name: string; badgeKey: "available" | "comingSoon"; available: boolean; logo: string }[] = [
  { id: "modrinth", name: "Modrinth", badgeKey: "available", available: true, logo: modrinthLogo },
  { id: "curseforge", name: "CurseForge", badgeKey: "comingSoon", available: false, logo: curseforgeLogo },
];

export function ContentProviderSelect({ value, onValueChange }: ContentProviderSelectProps) {
  const { t } = useTranslation("content");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const selectedProvider = providers.find((provider) => provider.id === value) ?? providers[0];
  const navigableProviders = providers.map((provider) => ({ disabled: !provider.available }));

  const focusOption = (index: number) => {
    if (index < 0) return;
    setActiveIndex(index);
    window.requestAnimationFrame(() => optionRefs.current[index]?.focus());
  };

  const openMenu = (focusSelected: boolean) => {
    setOpen(true);
    if (!focusSelected) return;
    const selectedIndex = providers.findIndex((provider) => provider.id === value);
    focusOption(selectedIndex >= 0 && providers[selectedIndex].available
      ? selectedIndex
      : getNextEnabledOptionIndex(navigableProviders, -1, 1));
  };

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const selectProvider = (index: number) => {
    const provider = providers[index];
    if (!provider || !provider.available) return;
    onValueChange(provider.id);
    closeMenu(true);
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) openMenu(true);
      else focusOption(getNextEnabledOptionIndex(navigableProviders, activeIndex, event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) closeMenu(false);
      else openMenu(false);
    }
  };

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusOption(getNextEnabledOptionIndex(navigableProviders, index, event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusOption(getNextEnabledOptionIndex(navigableProviders, event.key === "Home" ? -1 : 0, event.key === "Home" ? 1 : -1));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectProvider(index);
    }
  };

  return (
    <div className="browse-source">
      <span>{t("providerSelect.source")}</span>
      <button
        ref={triggerRef}
        type="button"
        className="browse-source-trigger"
        aria-label={t("providerSelect.sourceAria", { name: selectedProvider.name })}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => open ? closeMenu(false) : openMenu(false)}
        onKeyDown={handleTriggerKeyDown}
      >
        <span>{selectedProvider.name}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <AnchoredPopover
        anchorRef={triggerRef}
        open={open}
        onClose={() => closeMenu(false)}
        onEscape={() => closeMenu(true)}
        align="end"
        className="browse-provider-popover"
        role="listbox"
        ariaLabel={t("providerSelect.providersAria")}
      >
        <div className="browse-provider-options">
          {providers.map((provider) => <button
            key={provider.id}
            ref={(element) => { optionRefs.current[providers.indexOf(provider)] = element; }}
            type="button"
            role="option"
            aria-selected={value === provider.id}
            aria-disabled={!provider.available || undefined}
            disabled={!provider.available}
            className={`browse-provider-option${value === provider.id ? " selected" : ""}`.trim()}
            onFocus={() => setActiveIndex(providers.indexOf(provider))}
            onKeyDown={(event) => handleOptionKeyDown(event, providers.indexOf(provider))}
            onClick={() => selectProvider(providers.indexOf(provider))}
          >
            <img className="browse-provider-logo" src={provider.logo} alt="" aria-hidden="true" draggable={false} />
            <span className="browse-provider-option-name">{provider.name}</span>
            <span className={`browse-provider-badge ${provider.available ? "available" : "coming-soon"}`}>{t(`providerSelect.badges.${provider.badgeKey}`)}</span>
          </button>)}
        </div>
      </AnchoredPopover>
    </div>
  );
}