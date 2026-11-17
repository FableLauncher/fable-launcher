// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { LauncherPreferences } from "../settings/preferences";
import type { AccountState, Instance, InstanceOrganization, LibraryGroup } from "../../types/instance";

export type StartupStage =
  | "checkingUpdates"
  | "initializing"
  | "checkingResources"
  | "checkingDirectories"
  | "loadingConfiguration"
  | "loadingInstances"
  | "downloadingUpdate"
  | "verifyingUpdate"
  | "checkingAccounts"
  | "accountCheckFailed"
  | "finalizing";

export const MIN_SPLASH_DISPLAY_MS = 4_000;
export const STARTUP_STATUS_MIN_DISPLAY_MS = 600;
export const STARTUP_PROGRESS_COMPLETION_MS = 320;
export const STARTUP_EXIT_TRANSITION_MS = 220;

export interface StartupProgressEvent {
  attemptId: string;
  stage: StartupStage;
  progress: number;
}

export interface StartupFailure {
  code: string;
  message: string;
  retryable: boolean;
}

export interface StartupReport {
  preferences: LauncherPreferences;
  libraryGroups: LibraryGroup[];
  instanceOrganization: Record<string, InstanceOrganization>;
  instances: Instance[];
  accountState: AccountState;
  accountStateError?: string | null;
}

export type StartupUpdateStatus =
  | { status: "disabled" }
  | { status: "upToDate" }
  | { status: "available"; version: string }
  | { status: "warning"; message: string };

export type StartupState =
  | { status: "loading"; attemptId: string; stage: StartupStage; progress: number }
  | { status: "completing"; attemptId: string; report: StartupReport }
  | { status: "exiting"; attemptId: string; report: StartupReport }
  | { status: "ready"; report: StartupReport }
  | { status: "error"; attemptId: string; failure: StartupFailure };

export type StartupAction =
  | { type: "retry"; attemptId: string }
  | { type: "progress"; event: StartupProgressEvent }
  | { type: "success"; attemptId: string; report: StartupReport }
  | { type: "exit"; attemptId: string }
  | { type: "ready"; attemptId: string }
  | { type: "failure"; attemptId: string; failure: StartupFailure };

export interface StartupClock {
  now: () => number;
  wait: (durationMs: number, signal: AbortSignal) => Promise<void>;
}

export class StartupStatusPresenter {
  private readonly queue: StartupStage[] = [];
  private readonly completion: Promise<void>;
  private resolveCompletion!: () => void;
  private currentStage: StartupStage | null = null;
  private currentStageStartedAt = 0;
  private pumping = false;
  private finished = false;
  private settled = false;
  private readonly onStage: (stage: StartupStage) => void;
  private readonly signal: AbortSignal;
  private readonly clock: StartupClock;

  constructor(
    initialStage: StartupStage,
    onStage: (stage: StartupStage) => void,
    signal: AbortSignal,
    clock: StartupClock = startupClock,
  ) {
    this.onStage = onStage;
    this.signal = signal;
    this.clock = clock;
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve;
    });
    if (signal.aborted) {
      this.settled = true;
      this.resolveCompletion();
      return;
    }
    signal.addEventListener("abort", this.resolveCompletion, { once: true });
    this.push(initialStage);
  }

  push(stage: StartupStage) {
    if (this.finished || this.signal.aborted) return;
    const lastQueuedStage = this.queue[this.queue.length - 1];
    if (stage === lastQueuedStage || (this.queue.length === 0 && stage === this.currentStage)) return;
    this.queue.push(stage);
    this.pump();
  }

  finish(): Promise<void> {
    this.finished = true;
    this.pump();
    return this.completion;
  }

  private pump() {
    if (this.pumping || this.settled || this.signal.aborted) return;
    this.pumping = true;
    void this.runQueue()
      .catch((error: unknown) => {
        if (!this.signal.aborted) {
          console.error("Unable to pace startup status messages.", error);
          this.settled = true;
          this.signal.removeEventListener("abort", this.resolveCompletion);
          this.resolveCompletion();
        }
      })
      .finally(() => {
        this.pumping = false;
        if (this.queue.length > 0 || (this.finished && !this.settled)) this.pump();
      });
  }

  private async runQueue() {
    while (!this.signal.aborted) {
      if (this.queue.length === 0) {
        if (!this.finished || this.currentStage === null) return;
        const remaining = Math.max(
          0,
          STARTUP_STATUS_MIN_DISPLAY_MS - (this.clock.now() - this.currentStageStartedAt),
        );
        if (remaining > 0) await this.clock.wait(remaining, this.signal);
        if (this.queue.length > 0) continue;
        this.settled = true;
        this.signal.removeEventListener("abort", this.resolveCompletion);
        this.resolveCompletion();
        return;
      }

      const remaining = this.currentStage === null
        ? 0
        : Math.max(
          0,
          STARTUP_STATUS_MIN_DISPLAY_MS - (this.clock.now() - this.currentStageStartedAt),
        );
      if (remaining > 0) await this.clock.wait(remaining, this.signal);
      const stage = this.queue.shift();
      if (!stage) continue;
      this.currentStage = stage;
      this.currentStageStartedAt = this.clock.now();
      this.onStage(stage);
    }
  }
}

const startupClock: StartupClock = {
  now: () => performance.now(),
  wait: (durationMs, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Startup attempt cancelled.", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, durationMs);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(new DOMException("Startup attempt cancelled.", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
  }),
};

export function createStartupState(attemptId: string): StartupState {
  return { status: "loading", attemptId, stage: "checkingUpdates", progress: 0 };
}

export function startupStatusMessage(stage: StartupStage): string {
  return stage === "checkingUpdates" ? "Checking for updates..." : "Starting launcher...";
}

export function reduceStartupState(state: StartupState, action: StartupAction): StartupState {
  if (action.type === "retry") return createStartupState(action.attemptId);
  if (action.type === "progress") {
    if (state.status !== "loading" || action.event.attemptId !== state.attemptId) return state;
    const reportedProgress = Number.isFinite(action.event.progress) ? action.event.progress : state.progress;
    const progress = Math.max(state.progress, Math.min(95, Math.max(0, reportedProgress)));
    return {
      ...state,
      stage: reportedProgress >= state.progress ? action.event.stage : state.stage,
      progress,
    };
  }
  if (action.type === "success") {
    if (state.status !== "loading" || action.attemptId !== state.attemptId) return state;
    return { status: "completing", attemptId: state.attemptId, report: action.report };
  }
  if (action.type === "exit") {
    if (state.status !== "completing" || action.attemptId !== state.attemptId) return state;
    return { status: "exiting", attemptId: state.attemptId, report: state.report };
  }
  if (action.type === "ready") {
    if (state.status !== "exiting" || action.attemptId !== state.attemptId) return state;
    return { status: "ready", report: state.report };
  }
  if (
    (state.status !== "loading" && state.status !== "completing" && state.status !== "exiting")
    || action.attemptId !== state.attemptId
  ) return state;
  if (action.type === "failure") return { status: "error", attemptId: state.attemptId, failure: action.failure };
  return state;
}

export async function presentStartupSuccess(
  visibleAt: number,
  signal: AbortSignal,
  onExit: () => void,
  onReady: () => void,
  reducedMotion = false,
  clock: StartupClock = startupClock,
  statusPresentation: Promise<void> = Promise.resolve(),
): Promise<void> {
  const minimumRemaining = Math.max(0, MIN_SPLASH_DISPLAY_MS - (clock.now() - visibleAt));
  await Promise.all([
    minimumRemaining > 0 ? clock.wait(minimumRemaining, signal) : Promise.resolve(),
    reducedMotion ? Promise.resolve() : clock.wait(STARTUP_PROGRESS_COMPLETION_MS, signal),
    statusPresentation,
  ]);
  if (signal.aborted) throw new DOMException("Startup attempt cancelled.", "AbortError");
  onExit();
  if (!reducedMotion) await clock.wait(STARTUP_EXIT_TRANSITION_MS, signal);
  if (signal.aborted) throw new DOMException("Startup attempt cancelled.", "AbortError");
  onReady();
}

export function startStartupAttemptAfterCommit(
  signal: AbortSignal,
  start: () => Promise<void>,
): Promise<void> {
  return Promise.resolve().then(async () => {
    if (!signal.aborted) await start();
  });
}

export function normalizeStartupFailure(error: unknown): StartupFailure {
  if (
    error !== null
    && typeof error === "object"
    && "code" in error
    && typeof error.code === "string"
    && "message" in error
    && typeof error.message === "string"
    && "retryable" in error
    && typeof error.retryable === "boolean"
  ) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  return {
    code: "startupFailed",
    message: "Startup checks could not be completed. Retry launching Fable Launcher.",
    retryable: true,
  };
}

export interface StartupPorts {
  listen: (onProgress: (event: StartupProgressEvent) => void) => Promise<() => void>;
  checkResources: () => Promise<void>;
  validate: (attemptId: string) => Promise<StartupReport>;
}

export async function runStartupAttempt(
  attemptId: string,
  ports: StartupPorts,
  signal: AbortSignal,
  onProgress: (event: StartupProgressEvent) => void,
): Promise<StartupReport> {
  let unlisten: (() => void) | null = null;
  let disposed = false;
  let rejectAbort: ((error: DOMException) => void) | null = null;
  const abortListener = () => rejectAbort?.(new DOMException("Startup attempt cancelled.", "AbortError"));
  const dispose = () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
    if (signal.aborted) {
      reject(new DOMException("Startup attempt cancelled.", "AbortError"));
      return;
    }
    signal.addEventListener("abort", abortListener, { once: true });
  });

  try {
    const listening = ports.listen((event) => {
      if (!signal.aborted && event.attemptId === attemptId) onProgress(event);
    }).then((stop) => {
      if (disposed || signal.aborted) stop();
      else unlisten = stop;
    });
    await Promise.race([listening, abortPromise]);
    if (signal.aborted) throw new DOMException("Startup attempt cancelled.", "AbortError");
    onProgress({ attemptId, stage: "checkingResources", progress: 0 });
    await Promise.race([ports.checkResources(), abortPromise]);
    if (signal.aborted) throw new DOMException("Startup attempt cancelled.", "AbortError");
    return await Promise.race([ports.validate(attemptId), abortPromise]);
  } finally {
    signal.removeEventListener("abort", abortListener);
    rejectAbort = null;
    dispose();
  }
}
