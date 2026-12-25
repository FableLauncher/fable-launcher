// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { UserRound, X } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import fableLogoUrl from "../../assets/fable-logo.jpeg";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import { claimEscapeKeydown } from "../ui/escape";

interface AddAccountViewProps {
  isOpen: boolean;
  required?: boolean;
  accountLoadError?: string | null;
  profileLimitReached?: boolean;
  onClose: () => void;
  onMicrosoft: () => void;
  onOffline: () => void;
  onRetryAccounts?: () => void;
  onProfileLimitReached?: () => void;
}

export function AddAccountView({
  isOpen,
  required = false,
  accountLoadError = null,
  profileLimitReached = false,
  onClose,
  onMicrosoft,
  onOffline,
  onRetryAccounts,
  onProfileLimitReached = () => undefined,
}: AddAccountViewProps) {
  const { t } = useTranslation("accounts");
  const presence = useMotionPresence(isOpen, "normal");
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!claimEscapeKeydown(event)) return;
        if (required) {
          return;
        }
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]");
      if (!focusable?.length) {
        if (required) {
          event.preventDefault();
          dialogRef.current?.focus();
        }
        return;
      }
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
    window.addEventListener("keydown", handleKeyDown);
    const firstFocusable = dialogRef.current?.querySelector<HTMLElement>("button:not(:disabled), a[href]");
    (firstFocusable ?? dialogRef.current)?.focus();
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, required, accountLoadError]);

  if (!presence.isPresent) return null;

  return (
    <div
      className={`account-selector-backdrop fable-motion-presence fable-motion-backdrop${required ? " required" : ""}`}
      data-motion-phase={presence.phase}
      aria-hidden={presence.isInert || undefined}
      inert={presence.isInert}
      onClick={(event) => {
        if (!presence.isInert && !required && event.target === event.currentTarget) onClose();
      }}
    >
      <section ref={dialogRef} className="account-selector fable-motion-dialog" data-motion-phase={presence.phase} role="dialog" aria-modal="true" aria-labelledby="account-selector-title" tabIndex={-1}>
        {!required ? (
          <button type="button" className="account-selector-close" onClick={onClose} aria-label={t("accountSelector.close")} title={t("accountSelector.closeTitle")}>
            <X size={18} />
          </button>
        ) : null}

        <div className="account-selector-content">
          <span className="account-selector-emblem" aria-hidden="true"><img src={fableLogoUrl} alt="" /></span>
          <h1 id="account-selector-title">{t("accountSelector.title")}</h1>
          <p>{t("accountSelector.subtitle")}</p>

          <div className="account-selector-options">
            <button
              type="button"
              className={`account-selector-option microsoft${profileLimitReached ? " is-profile-limit" : ""}`}
              aria-disabled={profileLimitReached || undefined}
              onClick={() => profileLimitReached ? onProfileLimitReached() : onMicrosoft()}
            >
              <span className="microsoft-mark" aria-hidden="true"><i /><i /><i /><i /></span>
              <span>Microsoft</span>
            </button>
            <button
              type="button"
              className={`account-selector-option offline${profileLimitReached ? " is-profile-limit" : ""}`}
              aria-disabled={profileLimitReached || undefined}
              onClick={() => profileLimitReached ? onProfileLimitReached() : onOffline()}
            >
              <UserRound size={21} aria-hidden="true" />
              <span>{t("accountSelector.offline")}</span>
            </button>
          </div>
          <p className="account-selector-legal-notice">
            <Trans
              ns="accounts"
              i18nKey="accountSelector.legalNotice"
              components={{
                terms: <a href="https://fablelauncher.lol/terms" onClick={(event) => {
                  event.preventDefault();
                  void openUrl("https://fablelauncher.lol/terms").catch((error: unknown) => {
                    console.error("Unable to open the Fable Launcher Terms of Service.", error);
                  });
                }} />,
                privacy: <a href="https://fablelauncher.lol/privacy" onClick={(event) => {
                  event.preventDefault();
                  void openUrl("https://fablelauncher.lol/privacy").catch((error: unknown) => {
                    console.error("Unable to open the Fable Launcher Privacy Policy.", error);
                  });
                }} />,
              }}
            />
          </p>
          {accountLoadError ? (
            <div className="account-selector-error" role="alert">
              <span>{accountLoadError}</span>
              {onRetryAccounts ? <button type="button" onClick={onRetryAccounts}>{t("accountSelector.retry")}</button> : null}
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}