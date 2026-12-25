// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ArrowLeftRight, Check, CircleCheck, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { JavaRuntime, JavaRuntimeInstallResult, JavaSource, MinecraftInstallProgress } from "../../types/instance";
import { confirmAction } from "../ui/confirm";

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
  const { t } = useTranslation("settings");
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
    let result: JavaRuntimeInstallResult;
    try {
      result = await invoke<JavaRuntimeInstallResult>("install_java_runtime", {
        operationId,
        major,
        source,
      });
    } catch (installError) {
      console.error("Unable to install Java runtime", installError);
      setError(t("javaManager.errors.install", { major }));
      setInstallingMajor(null);
      setProgress(null);
      return;
    }

    try {
      await onRefresh();
    } catch (refreshError) {
      console.error("Unable to refresh Java runtimes after installation", refreshError);
      setError(t("javaManager.errors.refresh"));
      setInstallingMajor(null);
      setProgress(null);
      return;
    }

    try {
      await onPreferredJavaChange(result.runtime.path);
    } catch (selectError) {
      console.error("Unable to select newly installed Java runtime", selectError);
      setNotice(t("javaManager.notices.installedNotSelected", {
        major,
        source: javaSources.find((item) => item.id === result.source)?.label ?? result.source,
      }));
      setInstallingMajor(null);
      setProgress(null);
      return;
    }

    if (result.fallbackReason) {
      console.warn("Java runtime installation used a fallback source", result.fallbackReason);
      setNotice(t("javaManager.notices.installedFromFallback", {
        major,
        source: javaSources.find((item) => item.id === result.source)?.label ?? result.source,
        requestedSource: javaSources.find((item) => item.id === result.requestedSource)?.label ?? result.requestedSource,
      }));
    } else {
      setNotice(t("javaManager.notices.installed", { major }));
    }
    setInstallingMajor(null);
    setProgress(null);
  };

  const changeSource = async (nextSource: JavaSource) => {
    setError("");
    try {
      await onSourceChange(nextSource);
    } catch (sourceError) {
      console.error("Unable to save Java source preference", sourceError);
      setError(t("javaManager.errors.saveSource"));
    }
  };

  const remove = async (runtime: JavaRuntime) => {
    if (!await confirmAction(t("javaManager.confirmRemove", { major: runtime.majorVersion }))) return;
    setError("");
    setNotice("");
    try {
      await invoke("remove_java_runtime", { javaPath: runtime.path });
      if (preferredJavaPath === runtime.path) await onPreferredJavaChange("");
      await onRefresh();
      setNotice(t("javaManager.notices.removed", { major: runtime.majorVersion }));
    } catch (removeError) {
      console.error("Unable to remove managed Java runtime", removeError);
      setError(t("javaManager.errors.remove"));
    }
  };

  const select = async (runtime: JavaRuntime) => {
    setError("");
    try {
      await onPreferredJavaChange(runtime.path);
      setNotice(t("javaManager.notices.preferredAfterSave", { major: runtime.majorVersion }));
    } catch (selectError) {
      console.error("Unable to select Java runtime", selectError);
      setError(t("javaManager.errors.select"));
    }
  };

  return (
    <section className="java-manager" aria-label={t("javaManager.ariaLabel")}>
      <header className="java-manager-heading">
        <div>
          <h3>{t("javaManager.title")}</h3>
          <p>{t("javaManager.description")}</p>
        </div>
      </header>

      <div className="java-source-selector">
        <div><strong>{t("javaManager.source.title")}</strong><small>{t("javaManager.source.description")}</small></div>
        <div className="java-source-options" role="group" aria-label={t("javaManager.source.title")}>
          {javaSources.map((item) => <button key={item.id} type="button" aria-pressed={source === item.id} onClick={() => void changeSource(item.id)}>{item.label}</button>)}
        </div>
      </div>

      <div className="java-runtimes-heading"><strong>{t("javaManager.runtimes.title")}</strong><span>{t("javaManager.runtimes.description")}</span></div>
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
                <small>{runtime ? <><CircleCheck size={13} /> {runtime.runtimeVersion} · {runtime.provider}{runtime.managed ? ` · ${t("javaManager.runtime.managed")}` : ` · ${t("javaManager.runtime.detected")}`}</> : t("javaManager.runtime.notInstalled", { source: javaSources.find((item) => item.id === source)?.label ?? source })}</small>
                {installing && progress ? <div className="java-runtime-progress" role="progressbar" aria-label={t("javaManager.progress.installing", { major })} aria-valuenow={Math.round(progress.percentage)} aria-valuemin={0} aria-valuemax={100}>
                  <span style={{ width: `${Math.max(0, Math.min(100, progress.percentage))}%` }} />
                  <small>{t("javaManager.progress.installing", { major })}{progress.total > 0 ? ` ${t("javaManager.progress.percentage", { percentage: Math.round(progress.percentage) })}` : "..."}</small>
                </div> : null}
              </div>
              <button type="button" className={`java-runtime-select ${selected ? "selected" : ""}`} title={runtime ? t("javaManager.actions.select", { major }) : t("javaManager.actions.autoSelect")} aria-label={t("javaManager.actions.select", { major })} disabled={!runtime || selected || installingMajor !== null} onClick={() => runtime && void select(runtime)}>
                {selected ? <Check size={17} /> : <ArrowLeftRight size={17} />}
              </button>
              {runtime?.managed ? <button type="button" className="java-runtime-remove" title={t("javaManager.actions.remove", { major })} aria-label={t("javaManager.actions.remove", { major })} disabled={installingMajor !== null} onClick={() => void remove(runtime)}><Trash2 size={16} /></button>
                : runtime ? <span className="java-runtime-installed">{t("javaManager.runtime.installed")}</span>
                  : <button type="button" className="java-runtime-install" disabled={installingMajor !== null || loading} onClick={() => void install(major)}>{installing ? t("javaManager.actions.installing") : t("javaManager.actions.install")}</button>}
            </div>
          );
        })}
      </div>
      {error ? <p className="java-manager-message error" role="alert">{error}</p> : null}
      {notice ? <p className="java-manager-message" role="status">{notice}</p> : null}
      {loading ? <p className="java-manager-footnote">{t("javaManager.states.detecting")}</p> : <p className="java-manager-footnote">{t("javaManager.states.automaticInstallDetails")}</p>}
    </section>
  );
}
