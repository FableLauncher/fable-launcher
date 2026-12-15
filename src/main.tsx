// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import React from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import { ApplicationErrorBoundary } from "./components/layout/ApplicationErrorBoundary";
import { MinecraftConsole } from "./pages/MinecraftConsole";
import { isRuntimeJavaScriptError, sanitizeSensitiveText } from "./features/errors/runtime.ts";
import { ApplicationI18nProvider, i18n, initializeI18n } from "./i18n";
import englishErrors from "./i18n/locales/en/errors.json" with { type: "json" };

let applicationRoot: ReturnType<typeof ReactDOM.createRoot> | null = null;

function reportUnexpectedFrontendError(label: string, error: unknown) {
  const detail = isRuntimeJavaScriptError(error)
    ? {
      errorType: sanitizeSensitiveText(error.name),
      message: sanitizeSensitiveText(error.message),
      stack: error.stack ? sanitizeSensitiveText(error.stack) : null,
    }
    : {
      errorType: typeof error,
      message: sanitizeSensitiveText(String(error)),
    };
  console.error(label, detail);
}

function renderInitializationFailure(error: unknown) {
  const rootElement = document.getElementById("root");
  if (!rootElement) throw error;
  const fallback = (
    <main className="application-error-root" role="alert">
      <section className="application-error-screen">
        <h1>{englishErrors.applicationError.title}</h1>
        <p>{englishErrors.applicationError.description}</p>
      </section>
    </main>
  );
  applicationRoot ??= ReactDOM.createRoot(rootElement);
  applicationRoot.render(fallback);
}

class ConsoleErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: boolean }
> {
  state: { error: boolean } = { error: false };

  static getDerivedStateFromError() {
    return { error: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("Minecraft console React rendering failed.", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <main style={{ minHeight: "100vh", padding: 24, background: "#0b0c0e", color: "#f5f6f8", fontFamily: "Segoe UI, sans-serif" }}>
          <h1>{i18n.t("instances:console.renderFailure.title")}</h1>
          <p role="alert">{i18n.t("instances:console.renderFailure.description")}</p>
        </main>
      );
    }
    return this.props.children;
  }
}

function LauncherRoot() {
  const [recoveryAttempt, setRecoveryAttempt] = React.useState(0);
  return (
    <ApplicationErrorBoundary
      key={recoveryAttempt}
      context="application"
      onGoHome={() => setRecoveryAttempt((attempt) => attempt + 1)}
    >
      <ApplicationI18nProvider>
        <App />
      </ApplicationI18nProvider>
    </ApplicationErrorBoundary>
  );
}

async function initializeApplication() {
  try {
    await initializeI18n();
  } catch (error: unknown) {
    reportUnexpectedFrontendError("Fable Launcher localization initialization failed.", error);
    renderInitializationFailure(error);
    return;
  }

  try {
    mountApplication();
  } catch (error: unknown) {
    reportUnexpectedFrontendError("Fable Launcher initialization failed.", error);
    renderInitializationFailure(error);
  }
}

function mountApplication() {
  window.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  }, { capture: true });

  const consoleWindow = isTauri() && getCurrentWindow().label.startsWith("minecraft-console-");
  const consoleWindowLabel = isTauri() ? getCurrentWindow().label : "browser";
  console.info("Fable WebView entry loaded.", {
    isTauri: isTauri(),
    windowLabel: consoleWindowLabel,
    route: consoleWindow ? "minecraft-console" : "launcher",
  });
  if (consoleWindow) {
    const reportFrontendFailure = (message: string) => {
      console.error("Minecraft console frontend failure.", { windowLabel: consoleWindowLabel, message });
      const root = document.getElementById("root");
      if (!root) return;
      const alert = document.createElement("pre");
      alert.setAttribute("role", "alert");
      alert.style.cssText = "position:fixed;z-index:99999;inset:0 auto auto 0;max-width:100%;margin:0;padding:12px;background:#3d1010;color:#fff;white-space:pre-wrap;font:13px Consolas,monospace";
      alert.textContent = i18n.t("instances:console.errors.frontendFailure");
      root.append(alert);
    };
    window.addEventListener("error", (event) => reportFrontendFailure(event.message || "Unknown JavaScript error"));
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason;
      reportFrontendFailure(reason instanceof Error ? reason.message : String(reason));
    });
  } else {
    window.addEventListener("unhandledrejection", (event) => {
      reportUnexpectedFrontendError("Unhandled Fable Launcher promise rejection.", event.reason);
    });
  }

  const rootElement = document.getElementById("root");
  if (!rootElement) throw new Error("Fable Launcher root element is unavailable.");
  applicationRoot = ReactDOM.createRoot(rootElement);
  applicationRoot.render(
    <React.StrictMode>
      {consoleWindow
        ? <ApplicationI18nProvider>
          <ConsoleErrorBoundary><MinecraftConsole /></ConsoleErrorBoundary>
        </ApplicationI18nProvider>
        : <LauncherRoot />}
    </React.StrictMode>,
  );
  console.info("Fable React root render requested.", { route: consoleWindow ? "minecraft-console" : "launcher" });
}

await initializeApplication();
