// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ArrowLeftRight, Check, CircleCheck, Trash2 } from "lucide-react";
import type { JavaRuntime, JavaRuntimeInstallResult, JavaSource, MinecraftInstallProgress } from "../../types/instance";

const supportedJavaMajors = [25, 21, 17, 16, 8];
const javaSources: { id: JavaSource; label: string }[] = [
  { id: "mojang", label: "Mojang" },
  { id: "temurin", label: "Eclipse Temurin" },
  { id: "zulu", label: "Azul Zulu" },
];

interface JavaManagerProps {
  runtimes: JavaRuntime[];
  loading: boolean;
  preferredJavaPath: string;
  source: JavaSource;
  onRefresh: () => Promise<void>;
  onPreferredJavaChange: (path: string) => Promise<void>;
  onSourceChange: (source: JavaSource) => Promise<void>;
}

export function JavaManager({ runtimes, loading, preferredJavaPath, source, onRefresh, onPreferredJavaChange, onSourceChange }: JavaManagerProps) {
  const [installingMajor, setInstallingMajor] = useState<number | null>(null);
  const [progress, setProgress] = useState<MinecraftInstallProgress | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<MinecraftInstallProgress>("minecraft-install-progress", (event) => {
      if (active && event.payload.instanceId.startsWith("java-runtime-")) setProgress(event.payload);
    }).then((stop) => {
      unlisten = stop;
      if (!active) stop();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const install = async (major: number) => {
    const operationId = crypto.randomUUID();
    setInstallingMajor(major);
    setProgress(null);
    setError("");
    setNotice("");
    try {
      const result = await invoke<JavaRuntimeInstallResult>("install_java_runtime", {
        operationId,
        major,
        source,
      });
      await onRefresh();
      try {
        await onPreferredJavaChange(result.runtime.path);
      } catch {
        setNotice(`Java ${major} installed from ${javaSources.find((item) => item.id === result.source)?.label ?? result.source}, but could not be selected as preferred.`);
        return;
      }
      setNotice(result.fallbackReason ?? `Java ${major} installed. Its preferred-runtime setting will apply when you save Settings.`);
    } catch (installError) {
      setError(typeof installError === "string" ? installError : `Unable to install Java ${major}. You can retry the installation.`);
    } finally {
      setInstallingMajor(null);
      setProgress(null);
    }
  };

  const remove = async (runtime: JavaRuntime) => {
    if (!window.confirm(`Remove the Fable-managed Java ${runtime.majorVersion} runtime?`)) return;
    setError("");
    setNotice("");
    try {
      await invoke("remove_java_runtime", { javaPath: runtime.path });
      if (preferredJavaPath === runtime.path) await onPreferredJavaChange("");
      await onRefresh();
      setNotice(`Java ${runtime.majorVersion} removed.`);
    } catch (removeError) {
      setError(typeof removeError === "string" ? removeError : "Unable to remove this managed Java runtime.");
    }
  };

  const select = async (runtime: JavaRuntime) => {
    setError("");
    try {
      await onPreferredJavaChange(runtime.path);
      setNotice(`Java ${runtime.majorVersion} will be preferred after you save Settings.`);
    } catch (selectError) {
      setError(typeof selectError === "string" ? selectError : "Unable to select this Java runtime.");
    }
  };

  return (
    <section className="java-manager" aria-label="Java Manager">
      <header className="java-manager-heading">
        <div>
          <h3>Java Manager</h3>
          <p>Install and manage Java runtimes for Minecraft</p>
        </div>
      </header>

      <div className="java-source-selector">
        <div><strong>Default Java source</strong><small>Used by automatic installs when a runtime is needed</small></div>
        <div className="java-source-options" role="group" aria-label="Default Java source">
          {javaSources.map((item) => <button key={item.id} type="button" aria-pressed={source === item.id} onClick={() => void onSourceChange(item.id)}>{item.label}</button>)}
        </div>
      </div>

      <div className="java-runtimes-heading"><strong>Runtimes</strong><span>Installed automatically when a game needs them</span></div>
      <div className="java-manager-list">
        {supportedJavaMajors.map((major) => {
          const runtime = runtimes.find((item) => item.majorVersion === major);
          const installing = installingMajor === major;
          const selected = runtime?.path === preferredJavaPath;
          return (
            <div className="java-manager-runtime" key={major}>
              <span className={`java-major-badge ${runtime ? "installed" : ""}`}>{major}</span>
              <div className="java-runtime-info">
                <strong>Java {major}</strong>
                <small>{runtime ? <><CircleCheck size={13} /> {runtime.runtimeVersion} · {runtime.provider}{runtime.managed ? " · Fable-managed" : " · Detected"}</> : `Not installed · ${javaSources.find((item) => item.id === source)?.label}`}</small>
                {installing && progress ? <div className="java-runtime-progress" role="progressbar" aria-label={`Installing Java ${major}`} aria-valuenow={Math.round(progress.percentage)} aria-valuemin={0} aria-valuemax={100}>
                  <span style={{ width: `${Math.max(0, Math.min(100, progress.percentage))}%` }} />
                  <small>{progress.phase}{progress.total > 0 ? ` · ${Math.round(progress.percentage)}%` : "..."}</small>
                </div> : null}
              </div>
              <button type="button" className={`java-runtime-select ${selected ? "selected" : ""}`} title={runtime ? `Select Java ${major}` : "Java will be selected automatically when installed"} aria-label={`Select Java ${major}`} disabled={!runtime || selected || installingMajor !== null} onClick={() => runtime && void select(runtime)}>
                {selected ? <Check size={17} /> : <ArrowLeftRight size={17} />}
              </button>
              {runtime?.managed ? <button type="button" className="java-runtime-remove" title={`Remove Java ${major}`} aria-label={`Remove Java ${major}`} disabled={installingMajor !== null} onClick={() => void remove(runtime)}><Trash2 size={16} /></button>
                : runtime ? <span className="java-runtime-installed">Installed</span>
                  : <button type="button" className="java-runtime-install" disabled={installingMajor !== null || loading} onClick={() => void install(major)}>{installing ? "Installing..." : "Install"}</button>}
            </div>
          );
        })}
      </div>
      {error ? <p className="java-manager-message error" role="alert">{error}</p> : null}
      {notice ? <p className="java-manager-message" role="status">{notice}</p> : null}
      {loading ? <p className="java-manager-footnote">Detecting installed Java runtimes...</p> : <p className="java-manager-footnote">Automatic installation chooses Java from the selected source and verifies the executable before continuing.</p>}
    </section>
  );
}
