// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { LoaderCircle } from "lucide-react";
import { useEffect, useRef } from "react";
import type { MotionPresenceState } from "../../features/motion/useMotionPresence";
import { useTranslation } from "react-i18next";

interface ProfileSwitchOverlayProps {
  presence: MotionPresenceState;
  reducedMotion: boolean;
  animationIntensity: "full" | "reduced" | "off";
}

export function ProfileSwitchOverlay({ presence, reducedMotion, animationIntensity }: ProfileSwitchOverlayProps) {
  const { t } = useTranslation("common");
  const overlayRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!presence.isPresent) {
      returnFocusRef.current?.focus({ preventScroll: true });
      returnFocusRef.current = null;
      return;
    }

    if (!returnFocusRef.current) {
      const activeElement = document.activeElement;
      returnFocusRef.current = activeElement instanceof HTMLElement ? activeElement : null;
    }
    overlayRef.current?.focus({ preventScroll: true });
  }, [presence.isPresent]);

  useEffect(() => () => {
    returnFocusRef.current?.focus({ preventScroll: true });
  }, []);

  if (!presence.isPresent) return null;

  return (
    <div
      ref={overlayRef}
      className="profile-switch-overlay"
      data-motion-phase={presence.phase}
      data-reduced-motion={reducedMotion}
      data-animation-intensity={animationIntensity}
      role="dialog"
      aria-modal="true"
      aria-label={t("profile.loadingAria")}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.preventDefault();
        if (event.key === "Tab") {
          event.preventDefault();
          overlayRef.current?.focus({ preventScroll: true });
        }
      }}
    >
      <div className="profile-switch-loading" role="status" aria-live="polite" aria-atomic="true">
        <LoaderCircle className="profile-switch-spinner" size={36} strokeWidth={1.8} aria-hidden="true" />
        <span>{t("profile.loading")}</span>
      </div>
    </div>
  );
}