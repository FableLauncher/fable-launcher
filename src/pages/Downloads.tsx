// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { Check, CircleAlert, Download, RotateCcw, Trash2, X } from "lucide-react";
import { PageContainer } from "../components/layout/PageContainer";
import { Button } from "../components/ui/Button";
import { conciseInstallationError, type InstallationQueueJob } from "../features/content/installationQueue";
import type { Instance } from "../types/instance";

interface DownloadsProps {
  jobs: InstallationQueueJob[];
  instances: Instance[];
  onCancel: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onRemove: (jobId: string) => void;
}

function progressLabel(job: InstallationQueueJob) {
  return `${Math.round(job.progress.percentage)}%`;
}

export function Downloads({ jobs, instances, onCancel, onRetry, onRemove }: DownloadsProps) {
  const instanceNames = new Map(instances.map((instance) => [instance.id, instance.name]));
  const activeJobs = jobs.filter((job) => !["Completed", "Failed", "Cancelled"].includes(job.status));
  const completedJobs = jobs.filter((job) => job.status === "Completed");
  const failedJobs = jobs.filter((job) => job.status === "Failed" || job.status === "Cancelled");
  const renderJob = (job: InstallationQueueJob) => {
    const terminal = ["Completed", "Failed", "Cancelled"].includes(job.status);
    const target = job.instanceId ? instanceNames.get(job.instanceId) ?? "Instance" : "Creating instance";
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
              {job.status}
            </span>
          </div>
          <p>{job.kind === "minecraft" ? "Minecraft + loader" : job.kind === "repair" ? "Minecraft repair" : job.kind === "modpack-instance" ? "Modpack installation" : job.kind === "content-update" ? `${job.project.type} update` : job.kind === "fabric-api" ? "Fabric API" : job.project.type} · {target}</p>
          {job.error ? <p className="installation-queue-error" role="alert">{conciseInstallationError(job.error)}</p> : null}
          <div className="installation-queue-progress" aria-label={`Overall progress ${progressLabel(job)}`}>
            <div style={{ width: `${Math.max(0, Math.min(100, job.progress.percentage))}%` }} />
            <span>{progressLabel(job)}</span>
          </div>
        </div>
        <div className="installation-queue-actions">
          {!terminal ? <Button type="button" variant="ghost" onClick={() => onCancel(job.id)} aria-label={`Cancel ${job.project.title}`}><X size={16} /> Cancel</Button> : null}
          {(job.status === "Failed" || job.status === "Cancelled") && !job.error?.includes("Automatic retry is disabled")
            ? <Button type="button" variant="ghost" onClick={() => onRetry(job.id)} aria-label={`Retry ${job.project.title}`}><RotateCcw size={16} /> Retry</Button>
            : null}
          {terminal ? <Button type="button" variant="ghost" onClick={() => onRemove(job.id)} aria-label={`Remove ${job.project.title} from queue`}><Trash2 size={16} /></Button> : null}
        </div>
      </article>
    );
  };
  const sections = [
    { title: "Active", jobs: activeJobs },
    { title: "Completed", jobs: completedJobs },
    { title: "Failed", jobs: failedJobs },
  ];
  const hasJobs = sections.some((section) => section.jobs.length > 0);

  return (
    <PageContainer className="installation-queue-page">
      <header className="page-header">
        <div>
          <p className="page-kicker">Library</p>
          <h2>Downloads</h2>
          <p className="installation-queue-description">Track downloads and installations across your instances.</p>
        </div>
      </header>
      {!hasJobs ? (
        <div className="installation-queue-empty" role="status">
          <Download size={28} aria-hidden="true" />
          <h3>Your queue is empty</h3>
          <p>Install content from Browse and it will appear here.</p>
        </div>
      ) : (
        <div className="installation-queue-sections">
          {sections.map(({ title, jobs: sectionJobs }) => sectionJobs.length > 0 ? (
            <section className="installation-queue-section" key={title} aria-label={`${title} jobs`}>
              <h3>{title}</h3>
              <div className="installation-queue-list">{sectionJobs.map(renderJob)}</div>
            </section>
          ) : null)}
        </div>
      )}
    </PageContainer>
  );
}
