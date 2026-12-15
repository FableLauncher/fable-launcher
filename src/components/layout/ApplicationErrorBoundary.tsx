// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { Component, type ErrorInfo, type ReactNode } from "react";
import { APP_VERSION } from "../../config/appVersion.ts";
import englishErrors from "../../i18n/locales/en/errors.json" with { type: "json" };
import { i18n } from "../../i18n";
import { isRuntimeJavaScriptError, normalizeThrownValue, sanitizeSensitiveText } from "../../features/errors/runtime.ts";
import { ApplicationErrorScreen, type ApplicationErrorCopyKey } from "./ApplicationErrorScreen";

interface ApplicationErrorBoundaryProps {
  children: ReactNode;
  context: string;
  page?: string;
  onGoHome?: () => void;
  captureRuntimeErrors?: boolean;
}

interface ApplicationErrorBoundaryState {
  error: Error | null;
}

const fallbackCopy: Record<ApplicationErrorCopyKey, string> = {
  "applicationError.title": englishErrors.applicationError.title,
  "applicationError.description": englishErrors.applicationError.description,
  "applicationError.goHome": englishErrors.applicationError.goHome,
};

function translateErrorCopy(key: ApplicationErrorCopyKey): string {
  if (!i18n.isInitialized) return fallbackCopy[key];
  try {
    const translation = i18n.t(key, { ns: "errors", defaultValue: fallbackCopy[key] });
    return typeof translation === "string" ? translation : fallbackCopy[key];
  } catch {
    return fallbackCopy[key];
  }
}

export class ApplicationErrorBoundary extends Component<
  ApplicationErrorBoundaryProps,
  ApplicationErrorBoundaryState
> {
  state: ApplicationErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ApplicationErrorBoundaryState {
    return { error: normalizeThrownValue(error) };
  }

  componentDidMount() {
    if (this.props.captureRuntimeErrors && typeof window !== "undefined") {
      window.addEventListener("error", this.handleWindowError);
    }
  }

  componentWillUnmount() {
    if (this.props.captureRuntimeErrors && typeof window !== "undefined") {
      window.removeEventListener("error", this.handleWindowError);
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    this.logError(error, info.componentStack ?? null);
  }

  private handleWindowError = (event: ErrorEvent) => {
    if (!isRuntimeJavaScriptError(event.error) || this.state.error) return;
    this.logError(event.error, null);
    this.setState({ error: event.error });
  };

  private handleGoHome = () => {
    if (this.props.onGoHome) {
      this.props.onGoHome();
      return;
    }
    this.setState({ error: null });
  };

  private logError(thrownValue: unknown, componentStack: string | null) {
    const error = normalizeThrownValue(thrownValue);
    console.error("Fable Launcher encountered an unexpected frontend error.", {
      errorType: sanitizeSensitiveText(error.name),
      message: sanitizeSensitiveText(error.message),
      stack: error.stack ? sanitizeSensitiveText(error.stack) : null,
      componentStack: componentStack ? sanitizeSensitiveText(componentStack) : null,
      context: this.props.page
        ? `${this.props.context}:${this.props.page}`
        : this.props.context,
      timestamp: new Date().toISOString(),
      appVersion: APP_VERSION.version,
    });
  }

  render() {
    if (!this.state.error) return this.props.children;

    const screen = (
      <ApplicationErrorScreen
        translate={translateErrorCopy}
        onGoHome={this.handleGoHome}
      />
    );

    return this.props.context === "application"
      ? <div className="application-error-root">{screen}</div>
      : screen;
  }
}
