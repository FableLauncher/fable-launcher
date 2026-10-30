import { useLayoutEffect } from "react";
import { Button } from "../ui/Button";
import fableLogoUrl from "../../assets/fable-logo.jpeg";
import { APP_VERSION } from "../../config/appVersion.ts";
import { startupStatusMessage, type StartupFailure, type StartupStage } from "../../features/startup/model";
import "./StartupScreen.css";

export async function verifyStartupLogo() {
  const image = new Image();
  image.src = fableLogoUrl;
  try {
    await image.decode();
  } catch {
    throw {
      code: "requiredResourceUnavailable",
      message: "A required launcher resource could not be loaded. Retry launching Fable Launcher.",
      retryable: true,
    };
  }
}

interface StartupScreenProps {
  stage: StartupStage;
  progress: number;
  exiting?: boolean;
  onVisible?: () => void;
}

interface StartupFailureScreenProps {
  failure: StartupFailure;
  onRetry: () => void;
}

const clipboardAvailable = typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function";

export function StartupScreen({ stage, progress, exiting = false, onVisible }: StartupScreenProps) {
  useLayoutEffect(() => {
    onVisible?.();
  }, [onVisible]);

  return (
    <main className={`startup-screen${exiting ? " startup-screen-exiting" : ""}`} aria-label="Fable Launcher starting">
      <img className="startup-screen-logo" src={fableLogoUrl} alt="" />
      <div
        className="startup-progress-track"
        role="progressbar"
        aria-label="Startup progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(progress, 100)}
        data-stage={stage}
      >
        <span className="startup-progress-fill" style={{ width: `${Math.min(progress, 100)}%` }} />
      </div>
      <p className="startup-status" role="status" aria-live="polite">{startupStatusMessage(stage)}</p>
    </main>
  );
}

export function StartupFailureScreen({ failure, onRetry }: StartupFailureScreenProps) {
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
      <h1>Launcher couldn&apos;t start</h1>
      <p role="alert">{failure.message}</p>
      <small>Diagnostic code: {failure.code}</small>
      <div className="startup-failure-actions">
        {failure.retryable ? <Button type="button" onClick={onRetry}>Retry</Button> : null}
        {clipboardAvailable ? <Button type="button" variant="secondary" onClick={() => void copyDiagnostics()}>Copy diagnostics</Button> : null}
      </div>
    </main>
  );
}
