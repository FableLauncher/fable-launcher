// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useId, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { Check } from "lucide-react";
import { AnchoredPopover } from "./AnchoredPopover";

interface AnchoredComboboxProps {
  value: string;
  options: readonly string[];
  onValueChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  className?: string;
  popoverClassName?: string;
  matchAnchorWidth?: boolean;
}

export function AnchoredCombobox({ value, options, onValueChange, ariaLabel, placeholder, className = "", popoverClassName = "", matchAnchorWidth = false }: AnchoredComboboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const query = value.trim().toLocaleLowerCase();
  const filteredOptions = options.filter((option) => !query || option.toLocaleLowerCase().includes(query));
  const listboxOpen = open && filteredOptions.length > 0;

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    onValueChange(event.currentTarget.value);
    setActiveIndex(-1);
    setOpen(true);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && listboxOpen) {
      event.preventDefault();
      setOpen(false);
      setActiveIndex(-1);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (filteredOptions.length === 0) return;
      event.preventDefault();
      setOpen(true);
      setActiveIndex((current) => {
        const direction = event.key === "ArrowDown" ? 1 : -1;
        return current < 0
          ? direction > 0 ? 0 : filteredOptions.length - 1
          : (current + direction + filteredOptions.length) % filteredOptions.length;
      });
      return;
    }
    if (event.key === "Enter" && listboxOpen && activeIndex >= 0) {
      event.preventDefault();
      onValueChange(filteredOptions[activeIndex]);
      setOpen(false);
      setActiveIndex(-1);
    }
  };

  return (
    <>
      <input
        ref={inputRef}
        className={`fable-combobox-input ${className}`.trim()}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={listboxOpen}
        aria-controls={listboxId}
        aria-activedescendant={listboxOpen && activeIndex >= 0 ? `${listboxId}-option-${activeIndex}` : undefined}
        value={value}
        placeholder={placeholder}
        onFocus={() => setOpen(true)}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
      />
      <AnchoredPopover
        anchorRef={inputRef}
        open={listboxOpen}
        onClose={() => setOpen(false)}
        onEscape={() => { setOpen(false); setActiveIndex(-1); inputRef.current?.focus(); }}
        className={`fable-combobox-popover ${popoverClassName}`.trim()}
        matchAnchorWidth={matchAnchorWidth}
        role="listbox"
        ariaLabel={ariaLabel}
      >
        <div className="fable-combobox-options">
          {filteredOptions.map((option, index) => <button
            key={option}
            id={`${listboxId}-option-${index}`}
            type="button"
            role="option"
            aria-selected={value === option}
            tabIndex={-1}
            className={`fable-combobox-option${activeIndex === index ? " active" : ""}${value === option ? " selected" : ""}`.trim()}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={() => {
              onValueChange(option);
              setOpen(false);
              setActiveIndex(-1);
              inputRef.current?.focus();
            }}
          >
            <span>{option}</span>
            {value === option ? <Check size={14} aria-hidden="true" /> : null}
          </button>)}
        </div>
      </AnchoredPopover>
    </>
  );
}