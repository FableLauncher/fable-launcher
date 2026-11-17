// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown } from "lucide-react";
import { getNextEnabledOptionIndex } from "./optionNavigation";
import { AnchoredPopover } from "./AnchoredPopover";

export interface AnchoredSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface AnchoredSelectProps {
  value: string;
  options: readonly AnchoredSelectOption[];
  onValueChange: (value: string) => void;
  ariaLabel: string;
  className?: string;
  popoverClassName?: string;
  matchAnchorWidth?: boolean;
  disabled?: boolean;
  placeholder?: string;
}

export function AnchoredSelect({
  value,
  options,
  onValueChange,
  ariaLabel,
  className = "",
  popoverClassName = "",
  matchAnchorWidth = true,
  disabled = false,
  placeholder = "Select an option",
}: AnchoredSelectProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const typeaheadRef = useRef("");
  const typeaheadTimerRef = useRef<number | null>(null);
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const focusOption = (index: number) => {
    setActiveIndex(index);
    window.requestAnimationFrame(() => {
      listboxRef.current
        ?.querySelector<HTMLButtonElement>(`[data-option-index="${index}"]`)
        ?.focus();
    });
  };

  const openSelect = (focusOptions: boolean, preferredIndex = selectedIndex) => {
    const firstEnabled = getNextEnabledOptionIndex(options, -1, 1);
    const nextIndex = preferredIndex >= 0 && !options[preferredIndex]?.disabled
      ? preferredIndex
      : firstEnabled;
    setActiveIndex(nextIndex);
    setOpen(true);
    if (focusOptions && nextIndex >= 0) {
      window.requestAnimationFrame(() => {
        listboxRef.current
          ?.querySelector<HTMLButtonElement>(`[data-option-index="${nextIndex}"]`)
          ?.focus();
      });
    }
  };

  const closeSelect = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const selectOption = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    onValueChange(option.value);
    closeSelect(true);
  };

  useEffect(() => () => {
    if (typeaheadTimerRef.current !== null) window.clearTimeout(typeaheadTimerRef.current);
  }, []);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) openSelect(true, selectedIndex);
      else focusOption(getNextEnabledOptionIndex(options, activeIndex, event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) closeSelect(false);
      else openSelect(true, selectedIndex);
    }
  };

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSelect(true);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusOption(getNextEnabledOptionIndex(options, index, event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusOption(getNextEnabledOptionIndex(options, event.key === "Home" ? -1 : 0, event.key === "Home" ? 1 : -1));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectOption(index);
      return;
    }
    if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;

    const nextQuery = `${typeaheadRef.current}${event.key}`.toLocaleLowerCase();
    if (typeaheadTimerRef.current !== null) window.clearTimeout(typeaheadTimerRef.current);
    typeaheadRef.current = nextQuery;
    typeaheadTimerRef.current = window.setTimeout(() => { typeaheadRef.current = ""; }, 700);
    const search = (query: string) => {
      for (let step = 1; step <= options.length; step += 1) {
        const candidate = (index + step) % options.length;
        if (!options[candidate].disabled && options[candidate].label.toLocaleLowerCase().startsWith(query)) return candidate;
      }
      return -1;
    };
    const fullMatch = search(nextQuery);
    const match = fullMatch >= 0 ? fullMatch : search(event.key.toLocaleLowerCase());
    if (match >= 0) {
      event.preventDefault();
      focusOption(match);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`fable-select-trigger ${className}`.trim()}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        disabled={disabled}
        onClick={() => open ? closeSelect(false) : openSelect(false)}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="fable-select-value">{selectedOption?.label ?? placeholder}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      <AnchoredPopover
        anchorRef={triggerRef}
        open={open}
        onClose={() => closeSelect(false)}
        align="start"
        matchAnchorWidth={matchAnchorWidth}
        className={`fable-select-popover ${popoverClassName}`.trim()}
      >
        <div ref={listboxRef} id={listboxId} className="fable-select-options" role="listbox" aria-label={ariaLabel}>
          {options.map((option, index) => {
            const selected = option.value === value;
            return <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={selected}
              aria-disabled={option.disabled || undefined}
              disabled={option.disabled}
              data-option-index={index}
              className={`fable-select-option${selected ? " selected" : ""}${activeIndex === index ? " active" : ""}`.trim()}
              onFocus={() => setActiveIndex(index)}
              onKeyDown={(event) => handleOptionKeyDown(event, index)}
              onClick={() => selectOption(index)}
            >
              <span className="fable-select-option-copy">
                <span>{option.label}</span>
                {option.description ? <small>{option.description}</small> : null}
              </span>
              {selected ? <Check size={15} aria-hidden="true" /> : null}
            </button>;
          })}
        </div>
      </AnchoredPopover>
    </>
  );
}