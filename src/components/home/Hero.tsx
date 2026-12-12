// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { ArrowRight, Gamepad2, Play, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getInstanceIconUrl } from "../../features/instanceIcons";
import { loaderLabels, type Instance, type MinecraftLaunchState } from "../../types/instance";
import { Button } from "../ui/Button";
import { InstanceIconImage } from "../instances/InstanceIconImage";

interface HeroProps {
  instance?: Instance;
  launchState: MinecraftLaunchState;
  onLaunch: (instanceId: string) => void;
  onStop: (instanceId: string) => void;
  onInstall: (instanceId: string) => void;
  onOpenDetails: (instanceId: string) => void;
  onCreate: () => void;
}

export function Hero({ instance, launchState, onLaunch, onStop, onInstall, onOpenDetails, onCreate }: HeroProps) {
  const { t, i18n } = useTranslation("common");
  const launching = launchState === "launching";
  const running = launchState === "running";
  const stopping = launchState === "stopping";
  const installing = instance?.status === "installing";
  const launchLabel = running ? t("hero.stop") : launching ? t("hero.launchingAction") : stopping ? t("hero.stoppingAction") : installing ? t("hero.installingAction") : instance?.status === "ready" ? t("hero.play") : instance?.status === "failed" ? t("hero.retryInstall") : t("hero.installMinecraft");
  const iconSource = getInstanceIconUrl(instance?.icon);
  const action = instance?.status === "ready" ? onLaunch : onInstall;
  const heroStyle = iconSource ? {
    backgroundImage: `linear-gradient(90deg, rgba(6, 9, 14, 0.86) 0%, rgba(6, 9, 14, 0.58) 42%, rgba(6, 9, 14, 0.24) 100%), url(${iconSource})`,
    backgroundSize: "cover",
    backgroundPosition: "center",
  } as const : undefined;

  if (!instance) {
    return <section className="hero-panel hero-empty" aria-label={t("hero.emptyAria")}>
      <div><span className="hero-kicker">Fable Launcher</span><h2>{t("hero.emptyTitle")}</h2><p>{t("hero.emptyDescription")}</p></div>
      <Button type="button" onClick={onCreate} icon={<ArrowRight size={15} />}>{t("hero.create")}</Button>
    </section>;
  }

  return (
    <section className="hero-panel featured" aria-label={t("hero.featuredAria")} style={heroStyle}>
      <div className="hero-instance-icon" aria-hidden="true"><InstanceIconImage icon={instance.icon} fallback={instance.name.slice(0, 1).toUpperCase()} /></div>
      <div className="hero-content">
        <div className="hero-heading-row">
          <span className="hero-kicker">{t("hero.lastPlayed")}</span>
          <span className={`instance-state ${running ? "running" : instance.status}`}>{running ? t("hero.running") : launching ? t("hero.launching") : stopping ? t("hero.stopping") : instance.status.replace(/_/g, " ")}</span>
        </div>
        <h2>{instance.name}</h2>
        <p className="hero-tagline"><span>Minecraft {instance.minecraftVersion}</span><span>{loaderLabels[instance.loader]}{instance.loaderVersion ? ` ${instance.loaderVersion}` : ""}</span><span>{instance.lastPlayed ? t("hero.lastPlayedAt", { value: new Date(instance.lastPlayed * 1000).toLocaleDateString(i18n.resolvedLanguage ?? i18n.language) }) : t("hero.neverPlayed")}</span></p>
      </div>
      <div className="hero-actions">
        <Button type="button" variant={running ? "danger" : "primary"} icon={running ? <Square size={14} /> : <Play size={14} />} onClick={() => running ? onStop(instance.id) : action(instance.id)} disabled={launching || stopping || installing || (instance.status !== "ready" && instance.status !== "failed" && instance.status !== "not_installed")}>
          {launchLabel}
        </Button>
        <Button type="button" variant="secondary" icon={<Gamepad2 size={14} />} onClick={() => onOpenDetails(instance.id)}>{t("hero.instanceSettings")}</Button>
      </div>
    </section>
  );
}
