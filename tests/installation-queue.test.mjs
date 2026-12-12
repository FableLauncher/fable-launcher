// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { conciseInstallationError, InstallationQueueManager } from "../src/features/content/installationQueue.ts";

function project(id) {
  return {
    id,
    provider: "modrinth",
    slug: id,
    type: "mod",
    title: id,
    description: "",
    author: "test",
    downloads: null,
    followers: null,
    iconUrl: null,
    body: null,
    categories: [],
    gameVersions: [],
    loaders: [],
    clientSide: null,
    serverSide: null,
    pageUrl: `https://modrinth.com/mod/${id}`,
    publishedAt: "",
    updatedAt: "",
  };
}

function enqueue(manager, id, instanceId = id, kind = "content") {
  return manager.enqueue({
    dedupeKey: `content:${instanceId}:${id}`,
    project: project(id),
    instanceId,
    versionId: "version",
    worldName: null,
    kind,
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("enqueuing immediately publishes Queued before processing starts", () => {
  const manager = new InstallationQueueManager();
  const { job, added } = enqueue(manager, "instant");
  assert.equal(added, true);
  assert.equal(job.status, "Queued");
  assert.equal(manager.getJobs().length, 1);
});

test("a configured processor starts after the Queued state is published", async () => {
  const manager = new InstallationQueueManager();
  let started = false;
  manager.setProcessor(async () => { started = true; });
  const { job } = enqueue(manager, "visible-first");
  assert.equal(job.status, "Queued");
  assert.equal(started, false);
  await tick();
  assert.equal(started, true);
});

test("duplicate content and target clicks reuse the existing job", () => {
  const manager = new InstallationQueueManager();
  const first = enqueue(manager, "duplicate", "instance-1");
  const second = enqueue(manager, "duplicate", "instance-1");
  const otherTarget = enqueue(manager, "duplicate", "instance-2");
  assert.equal(first.added, true);
  assert.equal(second.added, false);
  assert.equal(second.job.id, first.job.id);
  assert.equal(otherTarget.added, true);
});

test("the queue execution API persists a resolved modpack version on its parent job", async () => {
  const priorStorage = globalThis.localStorage;
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  try {
    const manager = new InstallationQueueManager(1);
    let finish;
    manager.setProcessor(async (_job, execution) => {
      assert.equal(typeof execution.setVersion, "function");
      execution.setVersion("selected-version");
      await new Promise((resolve) => { finish = resolve; });
    });
    const { job } = manager.enqueue({
      dedupeKey: "modpack:modrinth:resolved-version",
      project: { ...project("resolved-version"), type: "modpack" },
      instanceId: null,
      versionId: null,
      worldName: null,
      kind: "modpack",
    });
    await tick();
    const saved = JSON.parse(values.get("fable.installationQueue.v1"));
    assert.equal(saved.find((candidate) => candidate.id === job.id)?.versionId, "selected-version");
    finish();
    await tick();
  } finally {
    if (priorStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = priorStorage;
  }
});

test("jobs are FIFO and conflicting instances never run concurrently", async () => {
  const manager = new InstallationQueueManager(2);
  const started = [];
  const resolvers = new Map();
  manager.setProcessor((job) => new Promise((resolve) => {
    started.push(job.project.id);
    resolvers.set(job.project.id, resolve);
  }));
  enqueue(manager, "first", "shared");
  enqueue(manager, "second", "shared");
  enqueue(manager, "independent", "other");
  await tick();
  assert.deepEqual(started, ["first", "independent"]);
  resolvers.get("first")();
  await tick();
  assert.deepEqual(started, ["first", "independent", "second"]);
  resolvers.get("independent")();
  resolvers.get("second")();
  await tick();
});

test("the global concurrency limit is enforced", async () => {
  const manager = new InstallationQueueManager(2);
  const started = [];
  const resolvers = new Map();
  manager.setProcessor((job) => new Promise((resolve) => {
    started.push(job.project.id);
    resolvers.set(job.project.id, resolve);
  }));
  enqueue(manager, "limit-a", "instance-a");
  enqueue(manager, "limit-b", "instance-b");
  enqueue(manager, "limit-c", "instance-c");
  await tick();
  assert.deepEqual(started, ["limit-a", "limit-b"]);
  resolvers.get("limit-a")();
  await tick();
  assert.deepEqual(started, ["limit-a", "limit-b", "limit-c"]);
  resolvers.get("limit-b")();
  resolvers.get("limit-c")();
  await tick();
});

test("a failed job does not block the next queued job", async () => {
  const manager = new InstallationQueueManager(1);
  const started = [];
  manager.setProcessor(async (job) => {
    started.push(job.project.id);
    if (job.project.id === "bad") throw new Error("expected failure");
  });
  const failed = enqueue(manager, "bad").job;
  enqueue(manager, "good");
  await tick();
  await tick();
  assert.deepEqual(started, ["bad", "good"]);
  assert.equal(manager.getJobs().find((job) => job.id === failed.id)?.status, "Failed");
  assert.equal(manager.getJobs().find((job) => job.project.id === "good")?.status, "Completed");
});

test("successful jobs record completion time and remain completed until retention expires", async () => {
  const manager = new InstallationQueueManager(1);
  let finish;
  manager.setProcessor(() => new Promise((resolve) => { finish = resolve; }));
  const job = enqueue(manager, "completion-lifecycle").job;
  await tick();
  assert.equal(manager.getJobs().find((candidate) => candidate.id === job.id)?.status, "Resolving dependencies");

  finish();
  await tick();
  const completed = manager.getJobs().find((candidate) => candidate.id === job.id);
  assert.equal(completed?.status, "Completed");
  assert.equal(completed?.progress.percentage, 100);
  assert.ok(completed?.completedAt && completed.completedAt >= job.createdAt);
});

test("retention removes only the completed queue record after its completion timer", async () => {
  const priorSetTimeout = globalThis.setTimeout;
  let retentionCallback;
  let installedContentCreated = false;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 60_000) {
      retentionCallback = callback;
      return 123456;
    }
    return priorSetTimeout(callback, delay, ...args);
  };
  try {
    const manager = new InstallationQueueManager(1);
    manager.setProcessor(async () => { installedContentCreated = true; });
    const job = enqueue(manager, "retention-removal").job;
    await tick();
    await tick();
    assert.equal(manager.getJobs().find((candidate) => candidate.id === job.id)?.status, "Completed");
    assert.equal(typeof retentionCallback, "function");
    retentionCallback();
    assert.equal(manager.getJobs().some((candidate) => candidate.id === job.id), false);
    assert.equal(installedContentCreated, true);
  } finally {
    globalThis.setTimeout = priorSetTimeout;
  }
});

test("queued cancellation, failed retry and terminal removal update only the selected job", async () => {
  const manager = new InstallationQueueManager(1);
  const cancelled = enqueue(manager, "cancel-me").job;
  const retry = enqueue(manager, "retry").job;
  manager.cancel(cancelled.id, async () => true);
  const attemptCounts = new Map();
  manager.setProcessor(async (job) => {
    const attempts = (attemptCounts.get(job.id) ?? 0) + 1;
    attemptCounts.set(job.id, attempts);
    if (job.project.id === "retry" && attempts === 1) throw new Error("temporary failure");
  });
  await tick();
  await tick();
  assert.equal(manager.getJobs().find((job) => job.id === cancelled.id)?.status, "Cancelled");
  assert.equal(manager.getJobs().find((job) => job.id === retry.id)?.status, "Failed");
  assert.equal(manager.retry(cancelled.id), true);
  assert.equal(manager.getJobs().find((job) => job.id === cancelled.id)?.status, "Resolving dependencies");
  await tick();
  assert.equal(manager.getJobs().find((job) => job.id === cancelled.id)?.status, "Completed");
  assert.equal(manager.retry(retry.id), true);
  await tick();
  assert.equal(manager.getJobs().find((job) => job.id === retry.id)?.status, "Completed");
  assert.equal(manager.remove(cancelled.id), true);
  assert.equal(manager.getJobs().some((job) => job.id === cancelled.id), false);
});

test("completed jobs expire after 60 seconds and restored jobs keep only their remaining retention", () => {
  const priorStorage = globalThis.localStorage;
  const priorSetTimeout = globalThis.setTimeout;
  const now = Date.now();
  const scheduledDelays = [];
  const values = new Map();
  const completedJob = {
    ...enqueue(new InstallationQueueManager(), "completed-retention").job,
    status: "Completed",
    progress: { percentage: 100, downloaded: null, total: null },
    completedAt: now - 35_000,
  };
  const expiredJob = {
    ...completedJob,
    id: "expired-completed-job",
    completedAt: now - 60_001,
  };
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  globalThis.setTimeout = (_callback, delay) => {
    scheduledDelays.push(delay);
    return scheduledDelays.length;
  };
  values.set("fable.installationQueue.v1", JSON.stringify([completedJob, expiredJob]));
  try {
    const restored = new InstallationQueueManager();
    assert.deepEqual(restored.getJobs().map((job) => job.id), [completedJob.id]);
    assert.equal(restored.getJobs()[0].status, "Completed");
    assert.equal(restored.getJobs()[0].completedAt, completedJob.completedAt);
    assert.equal(scheduledDelays.length, 1);
    assert.ok(scheduledDelays[0] > 24_900 && scheduledDelays[0] <= 25_000);
    assert.deepEqual(
      JSON.parse(values.get("fable.installationQueue.v1")).map((job) => job.id),
      [completedJob.id],
    );
  } finally {
    if (priorStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = priorStorage;
    globalThis.setTimeout = priorSetTimeout;
  }
});

test("late progress cannot revert a completed job", async () => {
  const manager = new InstallationQueueManager(1);
  manager.setProcessor(async () => {});
  const job = enqueue(manager, "finished").job;
  await tick();
  manager.reportProgress(job.instanceId, "Late download", {
    percentage: 55,
    downloaded: 55,
    total: 100,
  }, "Downloading");
  assert.equal(manager.getJobs().find((candidate) => candidate.id === job.id)?.status, "Completed");
});

test("modpack progress remains monotonic across stages and reaches 100 only after success", async () => {
  const manager = new InstallationQueueManager(1);
  let finish;
  manager.setProcessor(async (_job, execution) => {
    execution.setMilestone(3);
    execution.setStatus("Installing");
    execution.setMilestone(8);
    await new Promise((resolve) => { finish = resolve; });
  });
  const job = enqueue(manager, "progress-pack", "pack-instance", "modpack").job;
  await tick();

  manager.reportProgress(job.instanceId, "Modrinth .mrpack download", {
    percentage: 50,
    downloaded: 500,
    total: 1000,
  }, "Downloading");
  const duringArchive = manager.getJobs().find((candidate) => candidate.id === job.id).progress.percentage;
  manager.reportProgress(job.instanceId, "Parsing modrinth.index.json: completed", {
    percentage: null,
    downloaded: null,
    total: null,
  }, "Installing");
  const afterManifest = manager.getJobs().find((candidate) => candidate.id === job.id).progress.percentage;

  assert.ok(duringArchive >= 8 && duringArchive < 100);
  assert.ok(afterManifest >= duringArchive && afterManifest < 100);
  finish();
  await tick();
  assert.equal(manager.getJobs().find((candidate) => candidate.id === job.id).progress.percentage, 100);
});

test("queue error summaries do not expose paths, filenames or download URLs", () => {
  const message = conciseInstallationError(
    String.raw`Unable to verify C:\Users\user\AppData\cache\client.jar from https://example.invalid/files/client.jar`,
  );
  assert.doesNotMatch(message, /C:\\|client\.jar|https?:\/\//i);
  assert.match(message, /Check the launcher logs/i);
});

test("queue installation errors map to stable localized message keys", async () => {
  const queue = await import("../src/features/content/installationQueue.ts");

  assert.equal(typeof queue.installationErrorKey, "function");
  assert.equal(queue.installationErrorKey(
    "Installation was interrupted when Fable Launcher closed. Automatic retry is disabled; inspect the target instance before removing this job.",
    "Failed",
  ), "errors.interrupted");
  assert.equal(queue.installationErrorKey("Installation cancelled.", "Cancelled"), "errors.cancelled");
  assert.equal(queue.installationErrorKey(
    "Another queued installation is already running for this instance.",
    "Failed",
  ), "errors.concurrent");
  assert.equal(queue.installationErrorKey("Unable to download technical/path.jar", "Failed"), "errors.generic");
  assert.equal(queue.installationRetryDisabled(
    "Installation was interrupted when Fable Launcher closed. Automatic retry is disabled; inspect the target instance before removing this job.",
  ), true);
  assert.equal(queue.installationRetryDisabled("An installation failed."), false);
});

test("queued jobs restore while interrupted active jobs become failed", () => {
  const priorStorage = globalThis.localStorage;
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  try {
    const manager = new InstallationQueueManager();
    const queued = enqueue(manager, "persist-queued").job;
    const active = enqueue(manager, "persist-active").job;
    const activeJob = manager.getJobs().find((job) => job.id === active.id);
    const key = "fable.installationQueue.v1";
    values.set(key, JSON.stringify([
      queued,
      { ...activeJob, status: "Downloading" },
    ]));
    const restored = new InstallationQueueManager().getJobs();
    assert.equal(restored.find((job) => job.id === queued.id)?.status, "Queued");
    assert.equal(restored.find((job) => job.id === active.id)?.status, "Failed");
    assert.match(restored.find((job) => job.id === active.id)?.error ?? "", /interrupted/i);
    assert.equal(new InstallationQueueManager().retry(active.id), false);
  } finally {
    if (priorStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = priorStorage;
  }
});
