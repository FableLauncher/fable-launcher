// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ContentProject } from "./types";

export type InstallationQueueStatus =
  | "Queued"
  | "Resolving dependencies"
  | "Downloading"
  | "Installing"
  | "Completed"
  | "Failed"
  | "Cancelled";

export interface InstallationQueueProgress {
  percentage: number;
  downloaded: number | null;
  total: number | null;
}

export interface InstallationQueueJob {
  id: string;
  dedupeKey: string;
  project: ContentProject;
  instanceId: string | null;
  versionId: string | null;
  worldName: string | null;
  status: InstallationQueueStatus;
  progress: InstallationQueueProgress;
  error: string | null;
  createdAt: number;
  completedAt: number | null;
  kind: "content" | "modpack" | "minecraft" | "repair" | "modpack-instance" | "content-update" | "fabric-api";
  contentId?: string | null;
  navigateToTarget?: boolean;
}

export interface InstallationQueueExecution {
  setTarget(instanceId: string): void;
  setVersion(versionId: string): void;
  setMilestone(percentage: number): void;
  setStatus(status: InstallationQueueStatus): void;
  isCancelled(): boolean;
}

export type InstallationQueueProcessor = (
  job: InstallationQueueJob,
  execution: InstallationQueueExecution,
) => Promise<unknown>;

function createId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `install-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const INSTALLATION_QUEUE_STORAGE_KEY = "fable.installationQueue.v1";
const COMPLETED_JOB_RETENTION_MS = 60_000;
const INTERRUPTED_JOB_ERROR = "Installation was interrupted when Fable Launcher closed. Automatic retry is disabled; inspect the target instance before removing this job.";
const INSTALLATION_CANCELLED_ERROR = "Installation cancelled.";
const INSTANCE_INSTALL_CONFLICT_ERROR = "Another queued installation is already running for this instance.";

export function conciseInstallationError(error: string) {
  const containsTechnicalDetails = /https?:\/\/|[A-Za-z]:\\|(?:^|\s)\/(?:[^/\s]+\/)+|(?:^|\s)[^\s"'<>]+\.(?:jar|zip|mrpack|json|toml|xml|png|sha1|sha256|dat|properties|class|dll|exe)\b/i
    .test(error);
  if (containsTechnicalDetails) return "Installation failed. Check the launcher logs for details.";
  return error.replace(/\s+/g, " ").trim().slice(0, 240)
    || "Installation failed. Check the launcher logs for details.";
}

export type InstallationQueueErrorKey =
  | "errors.interrupted"
  | "errors.cancelled"
  | "errors.concurrent"
  | "errors.generic";

export function installationErrorKey(
  error: string | null,
  status: InstallationQueueStatus,
): InstallationQueueErrorKey | null {
  if (!error) return null;
  if (error === INTERRUPTED_JOB_ERROR) return "errors.interrupted";
  if (error === INSTALLATION_CANCELLED_ERROR || status === "Cancelled") return "errors.cancelled";
  if (error === INSTANCE_INSTALL_CONFLICT_ERROR) return "errors.concurrent";
  return "errors.generic";
}

export function installationRetryDisabled(error: string | null) {
  return error === INTERRUPTED_JOB_ERROR;
}

// Weighted phase estimates use real stage completion or in-stage download progress; only job success reaches 100%.
function estimateOverallProgress(
  kind: InstallationQueueJob["kind"],
  phase: string,
  stagePercentage: number | null,
) {
  const name = phase.toLowerCase();
  const completed = /:\s*completed\b/.test(name) || name === "complete";
  let range: [number, number];

  if (kind === "modpack" || kind === "modpack-instance") {
    if (name.includes("java")) range = [0, 5];
    else if (name.includes("loader") || name.includes("fabric installation") || name.includes("forge installation") || name.includes("quilt installation")) range = [82, 94];
    else if (name.includes(".mrpack") || name.includes("modrinth modpack download")) range = [25, 32];
    else if (name.includes("parsing") || name.includes("manifest") || name.includes("index")) range = [32, 36];
    else if (name.includes("modrinth modpack files") || name.includes("indexed modpack files")) range = [36, 66];
    else if (name.includes("override") || name.includes("installing modpack files") || name.includes("installing content") || name.includes("modpack content metadata") || name.includes("installed content metadata")) range = [66, 82];
    else if (name.includes("verif") || name.includes("final") || name.includes("metadata") || name === "complete") range = [94, 99];
    else range = [5, 25];
  } else if (kind === "minecraft" || kind === "repair") {
    if (name.includes("java")) range = [0, 5];
    else if (name.includes("loader") || name.includes("fabric installation") || name.includes("forge installation") || name.includes("quilt installation")) range = [70, 88];
    else if (name.includes("verif") || name.includes("final") || name === "complete") range = [88, 99];
    else range = [5, 70];
  } else {
    if (name.includes("resolv") || name.includes("dependenc") || name.includes("compatib")) range = [0, 12];
    else if (name.includes("verif") || name.includes("install") || name.includes("commit") || name.includes("metadata") || name === "complete") range = [82, 99];
    else range = [12, 82];
  }

  const progress = completed
    ? range[1]
    : range[0] + ((stagePercentage ?? 0) / 100) * (range[1] - range[0]);
  return Math.max(0, Math.min(99, progress));
}

function isQueueJob(value: unknown): value is InstallationQueueJob {
  if (!value || typeof value !== "object") return false;
  const job = value as Partial<InstallationQueueJob>;
  return typeof job.id === "string"
    && typeof job.dedupeKey === "string"
    && typeof job.project?.id === "string"
    && typeof job.project?.title === "string"
    && ["content", "modpack", "minecraft", "repair", "modpack-instance", "content-update", "fabric-api"].includes(job.kind ?? "")
    && ["Queued", "Resolving dependencies", "Downloading", "Installing", "Completed", "Failed", "Cancelled"].includes(job.status ?? "")
    && !!job.progress
    && (job.progress.percentage === null
      || (typeof job.progress.percentage === "number" && Number.isFinite(job.progress.percentage)))
    && typeof job.createdAt === "number"
    && (job.completedAt === undefined || job.completedAt === null
      || (typeof job.completedAt === "number" && Number.isFinite(job.completedAt)));
}

export class InstallationQueueManager {
  private jobs: InstallationQueueJob[] = [];
  private active = new Set<string>();
  private activeInstances = new Set<string>();
  private cancellationRequests = new Set<string>();
  private listeners = new Set<(jobs: InstallationQueueJob[]) => void>();
  private processor: InstallationQueueProcessor | null = null;
  private readonly concurrency: number;
  private pumpScheduled = false;
  private completionWaiters = new Map<string, Array<{ resolve: (result: unknown) => void; reject: (error: Error) => void }>>();
  private completionTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(concurrency = 2) {
    this.concurrency = Math.max(1, concurrency);
    if (typeof localStorage !== "undefined") {
      try {
        const saved = localStorage.getItem(INSTALLATION_QUEUE_STORAGE_KEY);
        if (saved) {
          const parsed: unknown = JSON.parse(saved);
          if (Array.isArray(parsed)) {
            this.jobs = parsed.filter(isQueueJob).map((job) => {
              const interrupted = ["Resolving dependencies", "Downloading", "Installing"].includes(job.status);
              const status = interrupted ? "Failed" : job.status;
              const percentage = status === "Completed"
                ? 100
                : Math.min(99, Math.max(0,
                  typeof job.progress.percentage === "number" ? job.progress.percentage : 0,
                ));
              return {
                ...job,
                status,
                completedAt: status === "Completed" && typeof job.completedAt === "number" ? job.completedAt : null,
                error: interrupted ? INTERRUPTED_JOB_ERROR : job.error,
                progress: {
                  percentage,
                  downloaded: typeof job.progress.downloaded === "number" ? job.progress.downloaded : null,
                  total: typeof job.progress.total === "number" ? job.progress.total : null,
                },
              };
            }).filter((job) =>
              job.status !== "Completed"
              || (job.completedAt !== null && job.completedAt + COMPLETED_JOB_RETENTION_MS > Date.now()));
          }
        }
      } catch (error) {
        console.error("Unable to restore the installation queue.", error);
      }
      for (const job of this.jobs) {
        if (job.status === "Completed" && job.completedAt !== null) this.scheduleCompletionRemoval(job);
      }
      this.persist();
    }
  }

  getJobs() {
    return this.jobs;
  }

  subscribe(listener: (jobs: InstallationQueueJob[]) => void) {
    this.listeners.add(listener);
    listener(this.jobs);
    return () => { this.listeners.delete(listener); };
  }

  setProcessor(processor: InstallationQueueProcessor) {
    this.processor = processor;
    this.pump();
  }

  waitFor(jobId: string) {
    const job = this.jobs.find((candidate) => candidate.id === jobId);
    if (!job) return Promise.reject(new Error("Installation job was not found."));
    if (job.status === "Completed") return Promise.resolve();
    if (job.status === "Failed" || job.status === "Cancelled") {
      return Promise.reject(new Error(job.error ?? job.status));
    }
    return new Promise<unknown>((resolve, reject) => {
      const waiters = this.completionWaiters.get(jobId) ?? [];
      waiters.push({ resolve, reject });
      this.completionWaiters.set(jobId, waiters);
    });
  }

  enqueue(input: Omit<InstallationQueueJob, "id" | "status" | "progress" | "error" | "createdAt" | "completedAt">) {
    let existing = this.jobs.find((job) =>
      job.dedupeKey === input.dedupeKey
      && !["Completed", "Failed", "Cancelled"].includes(job.status));
    if (existing) {
      if (input.navigateToTarget && !existing.navigateToTarget) {
        const existingId = existing.id;
        this.update(existingId, { navigateToTarget: true });
        existing = this.jobs.find((job) => job.id === existingId) ?? existing;
      }
      return { job: existing, added: false };
    }

    const job: InstallationQueueJob = {
      ...input,
      id: createId(),
      status: "Queued",
      progress: { percentage: 0, downloaded: null, total: null },
      error: null,
      createdAt: Date.now(),
      completedAt: null,
    };
    this.jobs = [...this.jobs, job];
    this.publish();
    this.schedulePump();
    return { job, added: true };
  }

  cancel(jobId: string, cancelActive: (instanceId: string) => Promise<boolean>) {
    const job = this.jobs.find((candidate) => candidate.id === jobId);
    if (!job || ["Completed", "Failed", "Cancelled"].includes(job.status)) return false;
    if (this.active.has(jobId)) {
      if (!job.instanceId) {
        this.cancellationRequests.add(jobId);
        return true;
      }
      void cancelActive(job.instanceId).catch((error: unknown) => {
        console.error("Unable to cancel queued content installation.", error);
      });
      return true;
    }
    this.update(jobId, { status: "Cancelled", error: INSTALLATION_CANCELLED_ERROR });
    return true;
  }

  retry(jobId: string) {
    const job = this.jobs.find((candidate) => candidate.id === jobId);
    if (!job || !["Failed", "Cancelled"].includes(job.status) || job.error === INTERRUPTED_JOB_ERROR) return false;
    this.update(jobId, {
      status: "Queued",
      error: null,
      progress: { percentage: 0, downloaded: null, total: null },
    });
    this.pump();
    return true;
  }

  remove(jobId: string) {
    const job = this.jobs.find((candidate) => candidate.id === jobId);
    if (!job || !["Completed", "Cancelled", "Failed"].includes(job.status)) return false;
    this.clearCompletionRemoval(jobId);
    this.jobs = this.jobs.filter((candidate) => candidate.id !== jobId);
    this.publish();
    return true;
  }

  reportProgress(
    instanceId: string,
    phase: string,
    progress: Omit<InstallationQueueProgress, "percentage"> & { percentage: number | null },
    status: "Resolving dependencies" | "Downloading" | "Installing",
  ) {
    const job = this.jobs.find((candidate) => candidate.instanceId === instanceId && this.active.has(candidate.id));
    if (!job || ["Completed", "Failed", "Cancelled"].includes(job.status)) return;
    if (job.status !== status) {
      console.info("[install-queue] Installation stage changed.", {
        jobId: job.id,
        status,
        elapsedMs: Date.now() - job.createdAt,
      });
    }
    const percentage = Math.max(
      job.progress.percentage,
      estimateOverallProgress(job.kind, phase, progress.percentage),
    );
    if (
      job.progress.percentage === percentage
      && job.progress.downloaded === progress.downloaded
      && job.progress.total === progress.total
      && job.status === status
    ) return;
    this.update(job.id, {
      progress: { percentage, downloaded: progress.downloaded, total: progress.total },
      status,
    });
  }

  private update(jobId: string, update: Partial<InstallationQueueJob>) {
    const index = this.jobs.findIndex((job) => job.id === jobId);
    if (index < 0) return;
    const current = this.jobs[index];
    if (["Completed", "Failed", "Cancelled"].includes(current.status) && update.status !== "Queued") return;
    const next = [...this.jobs];
    const updated = { ...current, ...update };
    if (update.status === "Completed" && current.status !== "Completed") {
      updated.completedAt = Date.now();
    } else if (update.status === "Queued") {
      updated.completedAt = null;
    }
    next[index] = updated;
    this.jobs = next;
    if (updated.status === "Completed" && updated.completedAt !== null) {
      this.scheduleCompletionRemoval(updated);
    } else if (update.status === "Queued") {
      this.clearCompletionRemoval(jobId);
    }
    this.publish();
  }

  private scheduleCompletionRemoval(job: InstallationQueueJob) {
    this.clearCompletionRemoval(job.id);
    if (job.completedAt === null) return;
    const remaining = Math.max(0, job.completedAt + COMPLETED_JOB_RETENTION_MS - Date.now());
    const timer = setTimeout(() => {
      this.completionTimers.delete(job.id);
      const latest = this.jobs.find((candidate) => candidate.id === job.id);
      if (latest?.status === "Completed") this.remove(job.id);
    }, remaining);
    const unref = Reflect.get(Object(timer), "unref");
    if (typeof unref === "function") unref.call(timer);
    this.completionTimers.set(job.id, timer);
  }

  private clearCompletionRemoval(jobId: string) {
    const timer = this.completionTimers.get(jobId);
    if (timer !== undefined) clearTimeout(timer);
    this.completionTimers.delete(jobId);
  }

  private advanceProgress(jobId: string, percentage: number) {
    const job = this.jobs.find((candidate) => candidate.id === jobId);
    if (!job || ["Completed", "Failed", "Cancelled"].includes(job.status)) return;
    const overall = Math.max(job.progress.percentage, Math.min(99, Math.max(0, percentage)));
    this.update(jobId, {
      progress: { percentage: overall, downloaded: null, total: null },
    });
  }

  private publish() {
    this.persist();
    for (const listener of this.listeners) listener(this.jobs);
  }

  private persist() {
    if (typeof localStorage === "undefined") return;
    try {
      localStorage.setItem(INSTALLATION_QUEUE_STORAGE_KEY, JSON.stringify(this.jobs));
    } catch (error) {
      console.error("Unable to save the installation queue.", error);
    }
  }

  private schedulePump() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    setTimeout(() => {
      this.pumpScheduled = false;
      this.pump();
    }, 0);
  }

  private pump() {
    if (!this.processor) return;
    while (this.active.size < this.concurrency) {
      const job = this.jobs.find((candidate) =>
        candidate.status === "Queued"
        && !this.active.has(candidate.id)
        && (!candidate.instanceId || !this.activeInstances.has(candidate.instanceId)));
      if (!job) return;
      this.active.add(job.id);
      if (job.instanceId) this.activeInstances.add(job.instanceId);
      this.update(job.id, { status: "Resolving dependencies" });
      const execution: InstallationQueueExecution = {
        setTarget: (instanceId) => {
          if (this.cancellationRequests.has(job.id)) throw new Error(INSTALLATION_CANCELLED_ERROR);
          if (this.activeInstances.has(instanceId) && job.instanceId !== instanceId) {
            throw new Error(INSTANCE_INSTALL_CONFLICT_ERROR);
          }
          if (job.instanceId) this.activeInstances.delete(job.instanceId);
          this.activeInstances.add(instanceId);
          this.update(job.id, { instanceId });
        },
        setVersion: (versionId) => this.update(job.id, { versionId }),
        setMilestone: (percentage) => this.advanceProgress(job.id, percentage),
        setStatus: (status) => this.update(job.id, { status }),
        isCancelled: () => this.cancellationRequests.has(job.id),
      };
      void this.processor(job, execution)
        .then((result) => {
          this.update(job.id, {
            status: "Completed",
            progress: { percentage: 100, downloaded: null, total: null },
          });
          this.resolveWaiters(job.id, result);
        })
        .catch((error: unknown) => {
          const rawMessage = typeof error === "string" ? error : error instanceof Error ? error.message : "Installation failed.";
          const message = conciseInstallationError(rawMessage);
          const status = /cancel/i.test(rawMessage) ? "Cancelled" : "Failed";
          console.error("[install-queue] Installation job failed.", { jobId: job.id, error });
          this.update(job.id, { status, error: message });
          this.rejectWaiters(job.id, new Error(message));
        })
        .finally(() => {
          const latest = this.jobs.find((candidate) => candidate.id === job.id);
          this.active.delete(job.id);
          this.cancellationRequests.delete(job.id);
          if (latest?.instanceId) this.activeInstances.delete(latest.instanceId);
          this.publish();
          this.pump();
        });
    }
  }

  private resolveWaiters(jobId: string, result: unknown) {
    const waiters = this.completionWaiters.get(jobId) ?? [];
    this.completionWaiters.delete(jobId);
    waiters.forEach(({ resolve }) => resolve(result));
  }

  private rejectWaiters(jobId: string, error: Error) {
    const waiters = this.completionWaiters.get(jobId) ?? [];
    this.completionWaiters.delete(jobId);
    waiters.forEach(({ reject }) => reject(error));
  }
}
