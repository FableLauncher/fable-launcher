// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export const MICROSOFT_APPLICATION_MIN_INTERVAL_MS = 3_000;

const RATE_LIMIT_MARKER = "FABLE_RATE_LIMIT:";

export type MicrosoftApplicationOutcome =
  | { kind: "success" }
  | { kind: "failure" }
  | { kind: "rate-limited"; retryAfterMs: number | null };

export type RunMicrosoftApplication = <T>(accountId: string, request: () => Promise<T>) => Promise<T>;
export type ObserveMicrosoftRateLimit = (accountId: string, retryAfterMs: number | null) => void;

export interface MicrosoftApplicationCooldownSnapshot {
  applying: boolean;
  blocked: boolean;
  deadline: number | null;
  message: string | null;
  remainingMs: number;
}

export interface MinecraftRateLimitDetails {
  endpoint: string;
  retryAfterMs: number | null;
  message: string;
}

export class MicrosoftApplicationCooldownManager {
  private readonly deadlines = new Map<string, number>();
  private inFlightAccountId: string | null = null;
  private requestStartedAt: number | null = null;

  tryBegin(accountId: string, now: number): boolean {
    if (!accountId || this.inFlightAccountId !== null || this.snapshot(accountId, now).remainingMs > 0) {
      return false;
    }
    this.inFlightAccountId = accountId;
    this.requestStartedAt = now;
    return true;
  }

  complete(accountId: string, outcome: MicrosoftApplicationOutcome, now: number): void {
    if (this.inFlightAccountId !== accountId || this.requestStartedAt === null) return;

    const minimumIntervalDeadline = this.requestStartedAt + MICROSOFT_APPLICATION_MIN_INTERVAL_MS;
    const successDeadline = outcome.kind === "success"
      ? now + MICROSOFT_APPLICATION_MIN_INTERVAL_MS
      : minimumIntervalDeadline;
    const serverDeadline = outcome.kind === "rate-limited"
      ? now + Math.max(MICROSOFT_APPLICATION_MIN_INTERVAL_MS, validDuration(outcome.retryAfterMs))
      : 0;
    const existingDeadline = this.deadlines.get(accountId) ?? 0;
    const deadline = Math.max(successDeadline, serverDeadline, existingDeadline);

    this.inFlightAccountId = null;
    this.requestStartedAt = null;
    if (deadline > now) this.deadlines.set(accountId, deadline);
    else this.deadlines.delete(accountId);
  }

  noteRateLimit(accountId: string, retryAfterMs: number | null, now: number): void {
    if (!accountId) return;
    const deadline = now + Math.max(MICROSOFT_APPLICATION_MIN_INTERVAL_MS, validDuration(retryAfterMs));
    this.deadlines.set(accountId, Math.max(this.deadlines.get(accountId) ?? 0, deadline));
  }

  snapshot(accountId: string, now: number): MicrosoftApplicationCooldownSnapshot {
    const storedDeadline = this.deadlines.get(accountId) ?? null;
    const deadline = storedDeadline !== null && storedDeadline > now ? storedDeadline : null;
    if (storedDeadline !== null && deadline === null) this.deadlines.delete(accountId);
    const remainingMs = deadline === null ? 0 : deadline - now;
    const seconds = Math.ceil(remainingMs / 1_000);

    return {
      applying: this.inFlightAccountId === accountId,
      blocked: this.inFlightAccountId !== null || remainingMs > 0,
      deadline,
      message: seconds > 0
        ? `Please wait ${seconds} ${seconds === 1 ? "second" : "seconds"}...`
        : null,
      remainingMs,
    };
  }
}

export function parseMinecraftRateLimitError(error: unknown): MinecraftRateLimitDetails | null {
  const message = errorMessage(error);
  if (!message) return null;
  const markerIndex = message.indexOf(RATE_LIMIT_MARKER);
  if (markerIndex < 0) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(message.slice(markerIndex + RATE_LIMIT_MARKER.length));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;

  const details = payload as Record<string, unknown>;
  if (typeof details.endpoint !== "string") return null;
  try {
    const endpoint = new URL(details.endpoint);
    if (endpoint.protocol !== "https:"
      || endpoint.hostname !== "api.minecraftservices.com"
      || endpoint.username
      || endpoint.password
      || endpoint.search
      || endpoint.hash) {
      return null;
    }
  } catch {
    return null;
  }

  const retryAfterMs = validDuration(details.retryAfterMs);
  const cleanMessage = message.slice(0, markerIndex).trim();
  return {
    endpoint: details.endpoint,
    retryAfterMs: typeof details.retryAfterMs === "number" && Number.isFinite(details.retryAfterMs) && details.retryAfterMs >= 0
      ? retryAfterMs
      : null,
    message: cleanMessage || `Minecraft is rate limiting requests at ${details.endpoint}.`,
  };
}

function errorMessage(error: unknown): string | null {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return null;
}

function validDuration(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}