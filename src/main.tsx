// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import React from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import { MinecraftConsole } from "./pages/MinecraftConsole";

class ConsoleErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("Minecraft console React rendering failed.", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <main style={{ minHeight: "100vh", padding: 24, background: "#0b0c0e", color: "#f5f6f8", fontFamily: "Segoe UI, sans-serif" }}>
          <h1>Minecraft Console failed to render</h1>
          <p role="alert">{this.state.error}</p>
          <p>Close this window and reopen Console from the instance overview.</p>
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
    alert.textContent = `Console frontend error: ${message}`;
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
    {consoleWindow
      ? <ConsoleErrorBoundary><MinecraftConsole /></ConsoleErrorBoundary>
      : <App />}
  </React.StrictMode>,
);
console.info("Fable React root render requested.", { route: consoleWindow ? "minecraft-console" : "launcher" });
