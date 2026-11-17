// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import fableLogoUrl from "../../assets/fable-logo.jpeg";
import { dismissBetaWarning, shouldShowBetaWarning } from "../../features/settings/betaWarning";
import type { BetaReleaseInfo } from "../../config/appVersion.ts";

interface BetaWarningDialogProps {
  isReady: boolean;
  release: BetaReleaseInfo;
}

export function BetaWarningDialog({ isReady, release }: BetaWarningDialogProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [preferenceLoaded, setPreferenceLoaded] = useState(false);

  useEffect(() => {
    if (!isReady || preferenceLoaded) return;
    try {
      setIsOpen(shouldShowBetaWarning(window.localStorage));
    } catch (error) {
      console.warn("Unable to read beta warning preference; showing the warning this launch.", error);
      setIsOpen(true);
    } finally {
      setPreferenceLoaded(true);
    }
  }, [isReady, preferenceLoaded]);

  const continueToLauncher = () => setIsOpen(false);

  const doNotShowAgain = () => {
    try {
      dismissBetaWarning(window.localStorage);
    } catch (error) {
      console.warn("Unable to save beta warning preference.", error);
    }
    setIsOpen(false);
  };

  return (
    <Modal
      isOpen={isReady && preferenceLoaded && isOpen}
      title={release.warningTitle}
      onClose={continueToLauncher}
      className="beta-warning-dialog"
      hideHeader
    >
      <div className="beta-warning-content">
        <img className="beta-warning-logo" src={fableLogoUrl} alt="Fable flame" />
        <p className="beta-warning-release">{release.releaseName}</p>
        <h2>{release.warningTitle}</h2>
        <p className="beta-warning-description">
          This version is still under development. Some features may be incomplete or change during development. You may encounter bugs, crashes, or unexpected behavior.
        </p>
        <div className="beta-warning-actions">
          <Button type="button" variant="primary" onClick={continueToLauncher}>Continue</Button>
          <Button type="button" variant="secondary" onClick={doNotShowAgain}>Don&apos;t show again</Button>
        </div>
      </div>
    </Modal>
  );
}
