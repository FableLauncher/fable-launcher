// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import React from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import { MinecraftConsole } from "./pages/MinecraftConsole";
import { ApplicationI18nProvider, i18n, initializeI18n } from "./i18n";

await initializeI18n();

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
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ApplicationI18nProvider>
      {consoleWindow
        ? <ConsoleErrorBoundary><MinecraftConsole /></ConsoleErrorBoundary>
        : <App />}
    </ApplicationI18nProvider>
  </React.StrictMode>,
);
console.info("Fable React root render requested.", { route: consoleWindow ? "minecraft-console" : "launcher" });
