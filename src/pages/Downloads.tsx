// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { Check, CircleAlert, Download, RotateCcw, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { PageContainer } from "../components/layout/PageContainer";
import { Button } from "../components/ui/Button";
import {
  installationErrorKey,
  installationRetryDisabled,
  type InstallationQueueJob,
  type InstallationQueueStatus,
} from "../features/content/installationQueue";
import type { ContentProjectType } from "../features/content/types";
import type { Instance } from "../types/instance";

interface DownloadsProps {
  jobs: InstallationQueueJob[];
  instances: Instance[];
  onCancel: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onRemove: (jobId: string) => void;
}

const statusKeys: Record<InstallationQueueStatus, string> = {
  Queued: "status.queued",
  "Resolving dependencies": "status.resolving",
  Downloading: "status.downloading",
  Installing: "status.installing",
  Completed: "status.completed",
  Failed: "status.failed",
  Cancelled: "status.cancelled",
};

const contentTypeKeys: Record<ContentProjectType, string> = {
  modpack: "contentTypes.modpack",
  mod: "contentTypes.mod",
  resourcepack: "contentTypes.resourcepack",
  shader: "contentTypes.shader",
  datapack: "contentTypes.datapack",
  world: "contentTypes.world",
};

function progressLabel(percentage: number, locale: string) {
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 })
    .format(percentage / 100);
}

export function Downloads({ jobs, instances, onCancel, onRetry, onRemove }: DownloadsProps) {
  const { t, i18n } = useTranslation("downloads");
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const instanceNames = new Map(instances.map((instance) => [instance.id, instance.name]));
  const activeJobs = jobs.filter((job) => !["Completed", "Failed", "Cancelled"].includes(job.status));
  const completedJobs = jobs.filter((job) => job.status === "Completed");
  const failedJobs = jobs.filter((job) => job.status === "Failed" || job.status === "Cancelled");
  const renderJob = (job: InstallationQueueJob) => {
    const terminal = ["Completed", "Failed", "Cancelled"].includes(job.status);
    const target = job.instanceId ? instanceNames.get(job.instanceId) ?? t("targets.instance") : t("targets.creatingInstance");
    const projectType = t(contentTypeKeys[job.project.type]);
    const jobType = job.kind === "minecraft"
      ? t("kinds.minecraft")
      : job.kind === "repair"
        ? t("kinds.repair")
        : job.kind === "modpack-instance"
          ? t("kinds.modpackInstallation")
          : job.kind === "content-update"
            ? t("kinds.contentUpdate", { type: projectType })
            : job.kind === "fabric-api"
              ? t("kinds.fabricApi")
              : projectType;
    const progressValue = Math.max(0, Math.min(100, job.progress.percentage));
    const percentage = progressLabel(progressValue, locale);
    const errorKey = installationErrorKey(job.error, job.status);
    return (
      <article className="installation-queue-job" key={job.id}>
        <div className="installation-queue-thumbnail">
          {job.project.iconUrl ? <img src={job.project.iconUrl} alt="" /> : <Download size={18} aria-hidden="true" />}
        </div>
        <div className="installation-queue-copy">
          <div className="installation-queue-title-row">
            <h3>{job.project.title}</h3>
            <span className={`installation-queue-status status-${job.status.toLowerCase().replace(/ /g, "-")}`}>
              {job.status === "Completed" ? <Check size={13} aria-hidden="true" /> : null}
              {job.status === "Failed" || job.status === "Cancelled" ? <CircleAlert size={13} aria-hidden="true" /> : null}
              {t(statusKeys[job.status])}
            </span>
          </div>
          <p>{jobType} · {target}</p>
          {errorKey ? <p className="installation-queue-error" role="alert">{t(errorKey)}</p> : null}
          <div
            className="installation-queue-progress"
            role="progressbar"
            aria-label={t("progress.overall", { percentage })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressValue}
          >
            <div style={{ width: `${progressValue}%` }} />
            <span>{percentage}</span>
          </div>
        </div>
        <div className="installation-queue-actions">
          {!terminal ? <Button type="button" variant="ghost" onClick={() => onCancel(job.id)} aria-label={t("actions.cancelProject", { projectTitle: job.project.title })}><X size={16} /> {t("actions.cancel")}</Button> : null}
          {(job.status === "Failed" || job.status === "Cancelled") && !installationRetryDisabled(job.error)
            ? <Button type="button" variant="ghost" onClick={() => onRetry(job.id)} aria-label={t("actions.retryProject", { projectTitle: job.project.title })}><RotateCcw size={16} /> {t("actions.retry")}</Button>
            : null}
          {terminal ? <Button type="button" variant="ghost" onClick={() => onRemove(job.id)} aria-label={t("actions.removeProject", { projectTitle: job.project.title })}><Trash2 size={16} /></Button> : null}
        </div>
      </article>
    );
  };
  const sections = [
    { key: "active", jobs: activeJobs },
    { key: "completed", jobs: completedJobs },
    { key: "failed", jobs: failedJobs },
  ];
  const hasJobs = sections.some((section) => section.jobs.length > 0);

  return (
    <PageContainer className="installation-queue-page">
      <header className="page-header">
        <div>
          <p className="page-kicker">{t("page.kicker")}</p>
          <h2>{t("page.title")}</h2>
          <p className="installation-queue-description">{t("page.description")}</p>
        </div>
      </header>
      {!hasJobs ? (
        <div className="installation-queue-empty" role="status">
          <Download size={28} aria-hidden="true" />
          <h3>{t("empty.title")}</h3>
          <p>{t("empty.description")}</p>
        </div>
      ) : (
        <div className="installation-queue-sections">
          {sections.map(({ key, jobs: sectionJobs }) => sectionJobs.length > 0 ? (
            <section className="installation-queue-section" key={key} aria-label={t("sections.jobs", { title: t(`sections.${key}`) })}>
              <h3>{t(`sections.${key}`)}</h3>
              <div className="installation-queue-list">{sectionJobs.map(renderJob)}</div>
            </section>
          ) : null)}
        </div>
      )}
    </PageContainer>
  );
}
