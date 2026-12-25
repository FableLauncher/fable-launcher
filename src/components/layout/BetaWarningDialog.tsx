// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import fableLogoUrl from "../../assets/fable-logo.jpeg";
import {
  dismissBetaWarning,
  dismissBetaWarningAfterAcknowledgement,
  shouldRenderBetaWarning,
} from "../../features/settings/betaWarning";
import type { BetaReleaseInfo } from "../../config/appVersion.ts";

interface BetaWarningDialogProps {
  isReady: boolean;
  release: BetaReleaseInfo;
  shouldShow: boolean;
}

export function BetaWarningDialog({ isReady, release, shouldShow }: BetaWarningDialogProps) {
  const { t } = useTranslation("common");
  const [dismissedLocally, setDismissedLocally] = useState(false);
  const [dismissalPending, setDismissalPending] = useState(false);
  const dismissalPendingRef = useRef(false);

  const continueToLauncher = async () => {
    if (dismissalPendingRef.current) return;
    dismissalPendingRef.current = true;
    setDismissalPending(true);
    try {
      await dismissBetaWarningAfterAcknowledgement(
        () => isTauri() ? invoke<void>("dismiss_beta_warning_for_session") : Promise.resolve(),
        () => setDismissedLocally(true),
      );
    } catch (error) {
      console.error("Unable to acknowledge beta warning dismissal.", error);
    } finally {
      dismissalPendingRef.current = false;
      setDismissalPending(false);
    }
  };

  const doNotShowAgain = async () => {
    if (dismissalPendingRef.current) return;
    dismissalPendingRef.current = true;
    setDismissalPending(true);
    try {
      await dismissBetaWarningAfterAcknowledgement(
        () => isTauri()
          ? invoke<void>("dismiss_beta_warning_permanently")
          : Promise.resolve().then(() => dismissBetaWarning(window.localStorage)),
        () => setDismissedLocally(true),
      );
    } catch (error) {
      console.error("Unable to save permanent beta warning dismissal.", error);
    } finally {
      dismissalPendingRef.current = false;
      setDismissalPending(false);
    }
  };

  return (
    <Modal
      isOpen={shouldRenderBetaWarning(isReady, shouldShow, dismissedLocally)}
      title={release.warningTitle}
      onClose={() => { void continueToLauncher(); }}
      className="beta-warning-dialog"
      hideHeader
    >
      <div className="beta-warning-content">
        <img className="beta-warning-logo" src={fableLogoUrl} alt={t("beta.flame")} />
        <p className="beta-warning-release">{release.releaseName}</p>
        <h2>{release.warningTitle}</h2>
        <p className="beta-warning-description">
          {t("beta.description")}
        </p>
        <div className="beta-warning-actions">
          <Button type="button" variant="primary" disabled={dismissalPending} onClick={() => { void continueToLauncher(); }}>{t("beta.continue")}</Button>
          <Button type="button" variant="secondary" disabled={dismissalPending} onClick={() => { void doNotShowAgain(); }}>{t("beta.dontShowAgain")}</Button>
        </div>
      </div>
    </Modal>
  );
}
