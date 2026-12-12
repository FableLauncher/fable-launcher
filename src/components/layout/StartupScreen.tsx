// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import fableLogoUrl from "../../assets/fable-logo.jpeg";
import { APP_VERSION } from "../../config/appVersion.ts";
import { type StartupFailure, type StartupStage } from "../../features/startup/model";
import { formatDownloadProgress } from "../../features/updates/model";
import type { InnoUpdateProgress } from "../../features/updates/inno";
import "./StartupScreen.css";

export async function verifyStartupLogo() {
  const image = new Image();
  image.src = fableLogoUrl;
  try {
    await image.decode();
  } catch {
    throw {
      code: "requiredResourceUnavailable",
      retryable: true,
    };
  }
}

interface StartupScreenProps {
  stage: StartupStage;
  progress: number;
  updateProgress?: InnoUpdateProgress | null;
  exiting?: boolean;
  onVisible?: () => void;
}

interface StartupFailureScreenProps {
  failure: StartupFailure;
  onRetry: () => void;
}

const clipboardAvailable = typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function";

export function StartupScreen({ stage, progress, updateProgress, exiting = false, onVisible }: StartupScreenProps) {
  const { t } = useTranslation("common");
  useLayoutEffect(() => {
    onVisible?.();
  }, [onVisible]);

  const updateBusy = updateProgress && [
    "checking",
    "updateAvailable",
    "downloading",
    "verifying",
    "preparingInstall",
    "installing",
    "restarting",
  ].includes(updateProgress.status);
  const updateStatusMessage = updateBusy ? (() => {
    switch (updateProgress.status) {
      case "checking": return t("startup.checkingUpdates");
      case "updateAvailable": return updateProgress.message ?? t("startup.updateAvailable");
      case "downloading": {
        const amount = formatDownloadProgress(updateProgress.downloadedBytes, updateProgress.totalBytes);
        const speed = updateProgress.bytesPerSecond
          ? ` · ${(updateProgress.bytesPerSecond / 1_000_000).toFixed(1)} MB/s`
          : "";
        return t("startup.downloadingUpdate", { amount, speed });
      }
      case "verifying": return t("startup.verifyingUpdate");
      case "preparingInstall": return t("startup.preparingUpdate");
      case "installing": return t("startup.installingUpdate");
      case "restarting": return t("startup.restarting");
      default: return stage === "checkingUpdates" ? t("startup.checkingUpdates") : t("startup.starting");
    }
  })() : stage === "checkingUpdates" ? t("startup.checkingUpdates") : t("startup.starting");
  const updatePercentage = updateBusy && updateProgress.totalBytes !== null
    ? updateProgress.percentage
    : null;
  const progressValue = updatePercentage ?? progress;
  const indeterminate = Boolean(updateBusy && updatePercentage === null);

  return (
    <main className={`startup-screen${exiting ? " startup-screen-exiting" : ""}`} aria-label={t("startup.startingAria")}>
      <img className="startup-screen-logo" src={fableLogoUrl} alt="" />
      <div
        className="startup-progress-track"
        role="progressbar"
        aria-label={t("startup.progressAria")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : Math.min(progressValue, 100)}
        aria-valuetext={updateBusy ? updateStatusMessage : undefined}
        data-stage={updateBusy ? updateProgress.status : stage}
        data-indeterminate={indeterminate}
      >
        <span className={`startup-progress-fill${indeterminate ? " startup-progress-fill-indeterminate" : ""}`} style={{ width: indeterminate ? undefined : `${Math.min(progressValue, 100)}%` }} />
      </div>
      <p className="startup-status" role="status" aria-live="polite">{updateStatusMessage}</p>
    </main>
  );
}

export function StartupFailureScreen({ failure, onRetry }: StartupFailureScreenProps) {
  const { t } = useTranslation("common");
  const failureMessage = (() => {
    if (failure.code === "requiredResourceUnavailable") return t("startup.resourceUnavailable");
    if (failure.code === "releaseCheckFailed") return t("startup.updateCheckFailed");
    if (failure.code === "startupFailed") return t("startup.genericFailure");
    return failure.message;
  })();
  const copyDiagnostics = async () => {
    if (!clipboardAvailable) return;
    try {
      await navigator.clipboard.writeText(
        `Fable Launcher startup failed\nVersion: ${APP_VERSION.version}\nCode: ${failure.code}`,
      );
    } catch (error) {
      console.warn("Unable to copy startup diagnostics.", error);
    }
  };

  return (
    <main className="startup-failure-screen">
      <img className="startup-failure-logo" src={fableLogoUrl} alt="" />
      <h1>{t("startup.failureTitle")}</h1>
      <p role="alert">{failureMessage}</p>
      <small>{t("startup.diagnosticCode", { code: failure.code })}</small>
      <div className="startup-failure-actions">
        {failure.retryable ? <Button type="button" onClick={onRetry}>{t("startup.retry")}</Button> : null}
        {clipboardAvailable ? <Button type="button" variant="secondary" onClick={() => void copyDiagnostics()}>{t("startup.copyDiagnostics")}</Button> : null}
      </div>
    </main>
  );
}
