// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export type ProfileSwitchResult<T> =
  | { status: "busy" }
  | { status: "aborted" }
  | { status: "completed"; value: T };

export const PROFILE_SWITCH_MINIMUM_VISIBLE_MS = 2000;

export interface ProfileSwitchRunnerOptions {
  minimumVisibleMs?: number;
  wait?: (durationMs: number, signal?: AbortSignal) => Promise<void>;
}

export interface ProfileSwitchRunner {
  isPending(): boolean;
  run<T>(
    operation: () => Promise<T>,
    onPendingChange: (pending: boolean) => void,
    signal?: AbortSignal,
  ): Promise<ProfileSwitchResult<T>>;
}

function waitForMinimumDuration(durationMs: number, signal?: AbortSignal): Promise<void> {
  if (durationMs <= 0 || signal?.aborted) return Promise.resolve();

  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    timer = setTimeout(finish, durationMs);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
}

export function createProfileSwitchRunner({
  minimumVisibleMs = 0,
  wait = waitForMinimumDuration,
}: ProfileSwitchRunnerOptions = {}): ProfileSwitchRunner {
  let pending = false;

  return {
    isPending: () => pending,
    async run<T>(
      operation: () => Promise<T>,
      onPendingChange: (pending: boolean) => void,
      signal?: AbortSignal,
    ): Promise<ProfileSwitchResult<T>> {
      if (pending) return { status: "busy" };
      if (signal?.aborted) return { status: "aborted" };

      pending = true;
      try {
        onPendingChange(true);
        const minimumDuration = wait(minimumVisibleMs, signal);
        let operationPromise: Promise<T>;
        try {
          operationPromise = Promise.resolve(operation());
        } catch (error) {
          operationPromise = Promise.reject(error);
        }
        let value: T;
        try {
          value = await operationPromise;
        } catch (error) {
          await minimumDuration;
          if (signal?.aborted) return { status: "aborted" };
          throw error;
        }
        await minimumDuration;
        if (signal?.aborted) return { status: "aborted" };
        return { status: "completed", value };
      } finally {
        pending = false;
        if (!signal?.aborted) onPendingChange(false);
      }
    },
  };
}