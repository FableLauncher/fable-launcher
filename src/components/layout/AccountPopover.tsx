// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { Plus, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import type { RefObject } from "react";
import type { Account } from "../../types/instance";
import { isUsableAccount } from "../../features/accounts/validation";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import { ProfileAvatar } from "./ProfileAvatar";
import { claimEscapeKeydown } from "../ui/escape";
import { hasReachedProfileLimit } from "../../features/accounts/profileLimit";

interface AccountPopoverProps {
  open: boolean;
  accounts: Account[];
  activeAccountId: string | null;
  avatarRefreshKey: number;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSelectAccount: (action: string) => void;
  onRemoveAccount: (accountId: string) => void;
  onAddAccount: () => void;
  onProfileLimitReached?: () => void;
}

function accountName(account: Account) {
  return account.accountType === "microsoft"
    ? account.minecraftProfile?.name ?? account.displayName
    : account.username;
}

function accountType(account: Account, t: (key: string) => string) {
  if (account.accountType === "offline") return t("popover.offline");
  if (account.requiresReauthentication || !account.minecraftProfile) return t("popover.signInRequired");
  return t("popover.microsoft");
}

function AccountAvatar({ account, refreshKey }: { account: Account; refreshKey: number }) {
  return <ProfileAvatar account={account} refreshKey={refreshKey} />;
}

export function AccountPopover({ open, accounts, activeAccountId, avatarRefreshKey, triggerRef, onClose, onSelectAccount, onRemoveAccount, onAddAccount, onProfileLimitReached = () => undefined }: AccountPopoverProps) {
  const { t } = useTranslation("accounts");
  const profileLimitReached = hasReachedProfileLimit(accounts.length);
  const [position, setPosition] = useState({ left: 8, top: 8, width: 0, maxHeight: 0 });
  const panelRef = useRef<HTMLDivElement>(null);
  const presence = useMotionPresence(open, "fast");
  const orderedAccounts = activeAccountId
    ? [...accounts].sort((first, second) => Number(second.id === activeAccountId) - Number(first.id === activeAccountId))
    : accounts;

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      if (!trigger) return;
      const nextPosition = {
        left: trigger.left,
        top: trigger.bottom,
        width: trigger.width,
        maxHeight: Math.max(0, window.innerHeight - trigger.bottom),
      };
      setPosition((current) => current.left === nextPosition.left
        && current.top === nextPosition.top
        && current.width === nextPosition.width
        && current.maxHeight === nextPosition.maxHeight
        ? current
        : nextPosition);
    };
    updatePosition();
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(updatePosition);
    if (triggerRef.current) resizeObserver?.observe(triggerRef.current);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.visualViewport?.addEventListener("resize", updatePosition);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.visualViewport?.removeEventListener("resize", updatePosition);
    };
  }, [open, accounts.length, triggerRef]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!claimEscapeKeydown(event)) return;
        onClose();
        triggerRef.current?.focus();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = panelRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose, triggerRef]);

  const chooseAccount = (account: Account) => {
    if (account.id === activeAccountId || !isUsableAccount(account)) return;
    onClose();
    triggerRef.current?.focus();
    onSelectAccount(`account-select:${account.id}`);
  };

  if (!presence.isPresent) return null;
  return createPortal(
    <div
      ref={panelRef}
      id="account-popover"
      className="account-popover fable-motion-presence fable-motion-menu"
      data-motion-phase={presence.phase}
      aria-hidden={presence.isInert || undefined}
      inert={presence.isInert}
      role="dialog"
      aria-label={t("popover.selector")}
      onMouseDown={(event) => event.stopPropagation()}
      style={{ left: position.left, top: position.top, width: position.width, maxHeight: position.maxHeight }}
    >
      <div id="account-popover-list" className="account-popover-list" aria-label={t("popover.savedAccounts")}>
        {orderedAccounts.map((account) => {
          const name = accountName(account);
          const selected = account.id === activeAccountId;
          const canSelect = isUsableAccount(account);
          return (
            <div key={`${account.accountType}:${account.id}`} className={`account-popover-account-row${selected ? " selected" : ""}`}>
              <button
                type="button"
                className="account-popover-account"
                aria-label={t(selected ? "popover.selectedAria" : "popover.selectAria", { name, type: accountType(account, t) })}
                aria-pressed={selected}
                disabled={!canSelect || selected}
                onClick={() => chooseAccount(account)}
              >
                <span className={`account-popover-selection${selected ? " selected" : ""}`} aria-hidden="true" />
                <AccountAvatar account={account} refreshKey={avatarRefreshKey} />
                <span className="account-popover-copy">
                  <strong title={name}>{name}</strong>
                  <span>{accountType(account, t)}</span>
                </span>
              </button>
              <button
                type="button"
                className="account-popover-action remove"
                aria-label={t("popover.removeAria", { name })}
                title={t("popover.removeAria", { name })}
                onClick={() => onRemoveAccount(account.id)}
              ><Trash2 size={16} /></button>
            </div>
          );
        })}
        {accounts.length === 0 ? <p className="account-popover-empty">{t("popover.noSaved")}</p> : null}
      </div>

      <div className="account-popover-footer">
        <button
          type="button"
          className={`account-popover-add${profileLimitReached ? " is-profile-limit" : ""}`}
          aria-disabled={profileLimitReached || undefined}
          onClick={() => {
            if (profileLimitReached) {
              onProfileLimitReached();
              return;
            }
            onClose();
            onAddAccount();
          }}
        >
          <Plus size={19} aria-hidden="true" />
          <span>{t("popover.addAccount")}</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}
