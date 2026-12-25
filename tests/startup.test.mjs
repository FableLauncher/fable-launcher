// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DEFAULT_LAUNCHER_PREFERENCES } from "../src/features/settings/preferences.ts";
import {
  createStartupState,
  MIN_SPLASH_DISPLAY_MS,
  presentStartupSuccess,
  reduceStartupState,
  runStartupAttempt,
  startStartupAttemptAfterCommit,
  STARTUP_EXIT_TRANSITION_MS,
  STARTUP_PROGRESS_COMPLETION_MS,
  STARTUP_STATUS_MIN_DISPLAY_MS,
  StartupStatusPresenter,
  startupStatusMessage,
} from "../src/features/startup/model.ts";

const report = {
  preferences: DEFAULT_LAUNCHER_PREFERENCES,
  betaWarningShouldShow: true,
  libraryGroups: [],
  instanceOrganization: {},
  instances: [],
  accountState: { accounts: [], activeAccountId: null },
};

function progress(attemptId, stage, value) {
  return { type: "progress", event: { attemptId, stage, progress: value } };
}

test("main application window starts maximized without changing its windowed bounds", async () => {
  const config = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(config.app.windows.length, 1);
  const [mainWindow] = config.app.windows;
  assert.equal(mainWindow.maximized, true);
  assert.equal(mainWindow.width, 1280);
  assert.equal(mainWindow.height, 720);
  assert.equal(mainWindow.minWidth, 1100);
  assert.equal(mainWindow.minHeight, 650);
  assert.equal(mainWindow.decorations, false);
});

class FakeStartupClock {
  current = 0;
  timers = [];

  now = () => this.current;

  wait = (durationMs, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Startup attempt cancelled.", "AbortError"));
      return;
    }
    const timer = { due: this.current + durationMs, active: true, resolve, signal, abort: null };
    timer.abort = () => {
      timer.active = false;
      signal.removeEventListener("abort", timer.abort);
      reject(new DOMException("Startup attempt cancelled.", "AbortError"));
    };
    signal.addEventListener("abort", timer.abort, { once: true });
    this.timers.push(timer);
  });

  advanceBy(durationMs) {
    this.current += durationMs;
    for (const timer of this.timers) {
      if (timer.active && timer.due <= this.current) {
        timer.active = false;
        timer.signal.removeEventListener("abort", timer.abort);
        timer.resolve();
      }
    }
    this.timers = this.timers.filter((timer) => timer.active);
  }

  pendingDurations() {
    return this.timers.filter((timer) => timer.active).map((timer) => timer.due - this.current).sort((a, b) => a - b);
  }
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

test("startup progress is monotonic and reaches 100 only after the validated report returns", () => {
  let state = createStartupState("first");
  for (const [stage, value] of [
    ["initializing", 0],
    ["checkingDirectories", 25],
    ["loadingConfiguration", 50],
    ["loadingInstances", 80],
    ["finalizing", 95],
  ]) {
    state = reduceStartupState(state, progress("first", stage, value));
  }
  assert.equal(state.status, "loading");
  assert.equal(state.progress, 95);

  state = reduceStartupState(state, progress("first", "loadingConfiguration", 50));
  assert.equal(state.status, "loading");
  assert.equal(state.progress, 95);

  state = reduceStartupState(state, progress("first", "finalizing", 100));
  assert.equal(state.status, "loading");
  assert.equal(state.progress, 95);
  state = reduceStartupState(state, { type: "success", attemptId: "first", report });
  assert.deepEqual(state, { status: "completing", attemptId: "first", report });
  state = reduceStartupState(state, { type: "exit", attemptId: "first" });
  assert.equal(state.status, "exiting");
  state = reduceStartupState(state, { type: "ready", attemptId: "first" });
  assert.deepEqual(state, { status: "ready", report });
});

test("startup screen distinguishes update checking from launcher startup", () => {
  const stages = [
    "checkingUpdates",
    "initializing",
    "checkingResources",
    "checkingDirectories",
    "loadingConfiguration",
    "loadingInstances",
    "checkingAccounts",
    "accountCheckFailed",
    "finalizing",
  ];
  const messages = stages.map(startupStatusMessage);
  assert.deepEqual([...new Set(messages)], ["Checking for updates...", "Starting launcher..."]);
  assert.equal(startupStatusMessage("checkingUpdates"), "Checking for updates...");
  assert.ok(stages.filter((stage) => stage !== "checkingUpdates")
    .every((stage) => startupStatusMessage(stage) === "Starting launcher..."));
});

test("quick startup presents each actual stage long enough before completing the four-second minimum", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  const shown = [];
  const visibleAt = clock.now();
  const presenter = new StartupStatusPresenter(
    "initializing",
    (stage) => shown.push({ stage, at: clock.now() }),
    controller.signal,
    clock,
  );
  for (const stage of ["checkingDirectories", "loadingConfiguration", "checkingAccounts", "finalizing"]) {
    presenter.push(stage);
  }
  let exitCount = 0;
  let readyCount = 0;
  const presentation = presentStartupSuccess(
    visibleAt,
    controller.signal,
    () => { exitCount += 1; },
    () => { readyCount += 1; },
    false,
    clock,
    presenter.finish(),
  );

  assert.deepEqual(shown.map(({ stage }) => stage), ["initializing"]);
  for (let index = 1; index < 5; index += 1) {
    clock.advanceBy(STARTUP_STATUS_MIN_DISPLAY_MS);
    await flushMicrotasks();
    assert.equal(shown[index].at - shown[index - 1].at, STARTUP_STATUS_MIN_DISPLAY_MS);
  }
  assert.deepEqual(shown.map(({ stage }) => stage), [
    "initializing",
    "checkingDirectories",
    "loadingConfiguration",
    "checkingAccounts",
    "finalizing",
  ]);
  assert.equal(exitCount, 0);
  clock.advanceBy(MIN_SPLASH_DISPLAY_MS - 4 * STARTUP_STATUS_MIN_DISPLAY_MS);
  await flushMicrotasks();
  assert.equal(exitCount, 1);
  assert.equal(readyCount, 0);
  clock.advanceBy(STARTUP_EXIT_TRANSITION_MS);
  await presentation;
  assert.equal(readyCount, 1);
  assert.ok(clock.now() - visibleAt >= MIN_SPLASH_DISPLAY_MS + STARTUP_EXIT_TRANSITION_MS);
});

test("startup taking six seconds transitions promptly after required work completes", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  let exitCount = 0;
  let readyCount = 0;
  clock.advanceBy(6_000);
  const presentation = presentStartupSuccess(
    0,
    controller.signal,
    () => { exitCount += 1; },
    () => { readyCount += 1; },
    false,
    clock,
  );

  assert.deepEqual(clock.pendingDurations(), [STARTUP_PROGRESS_COMPLETION_MS]);
  clock.advanceBy(STARTUP_PROGRESS_COMPLETION_MS);
  await flushMicrotasks();
  assert.equal(exitCount, 1);
  assert.equal(readyCount, 0);
  clock.advanceBy(STARTUP_EXIT_TRANSITION_MS);
  await presentation;
  assert.equal(readyCount, 1);
  assert.equal(clock.now(), 6_000 + STARTUP_PROGRESS_COMPLETION_MS + STARTUP_EXIT_TRANSITION_MS);
});

test("an account check stage can replace the prior label without inventing progress", () => {
  const state = reduceStartupState(
    reduceStartupState(createStartupState("accounts"), progress("accounts", "finalizing", 95)),
    progress("accounts", "checkingAccounts", 95),
  );
  assert.equal(state.status, "loading");
  assert.equal(state.stage, "checkingAccounts");
  assert.equal(state.progress, 95);
});

test("unmount cancellation clears pending status timers and releases startup presentation", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  const presenter = new StartupStatusPresenter("initializing", () => {}, controller.signal, clock);
  presenter.push("checkingAccounts");
  const completion = presenter.finish();
  await flushMicrotasks();
  assert.deepEqual(clock.pendingDurations(), [STARTUP_STATUS_MIN_DISPLAY_MS]);
  controller.abort();
  await completion;
  assert.deepEqual(clock.pendingDurations(), []);
});

test("startup stays visible until account lookup returns a saved, empty, or failed result", async () => {
  const outcomes = [
    {
      accountState: {
        accounts: [{ id: "offline-account", username: "Steve", uuid: "offline-account", accountType: "offline" }],
        activeAccountId: "offline-account",
      },
    },
    { accountState: { accounts: [], activeAccountId: null } },
    {
      accountState: { accounts: [], activeAccountId: null },
      accountStateError: "Saved accounts couldn't be checked.",
    },
  ];
  for (const outcome of outcomes) {
    let resolveValidation;
    const pendingValidation = new Promise((resolve) => { resolveValidation = resolve; });
    let state = createStartupState("account-check");
    const validation = runStartupAttempt("account-check", {
      async listen() { return () => {}; },
      async checkResources() {},
      validate() { return pendingValidation; },
    }, new AbortController().signal, (event) => {
      state = reduceStartupState(state, { type: "progress", event });
    });
    await flushMicrotasks();
    assert.equal(state.status, "loading");
    resolveValidation({ ...report, ...outcome });
    const result = await validation;
    state = reduceStartupState(state, { type: "success", attemptId: "account-check", report: result });
    assert.equal(state.status, "completing");
    if (state.status === "completing") {
      assert.deepEqual(state.report.accountState, outcome.accountState);
      assert.equal(state.report.accountStateError ?? null, outcome.accountStateError ?? null);
    }
  }
});

test("a critical startup failure enters an error state and retry starts cleanly", () => {
  let state = createStartupState("first");
  state = reduceStartupState(state, progress("first", "checkingDirectories", 25));
  state = reduceStartupState(state, {
    type: "failure",
    attemptId: "first",
    failure: { code: "configurationMalformed", message: "Settings could not be read.", retryable: true },
  });
  assert.equal(state.status, "error");
  if (state.status === "error") assert.equal(state.failure.code, "configurationMalformed");

  state = reduceStartupState(state, { type: "retry", attemptId: "second" });
  assert.deepEqual(state, { status: "loading", attemptId: "second", stage: "checkingUpdates", progress: 0 });
});

test("stale and duplicate startup events cannot advance a retry", () => {
  const state = createStartupState("second");
  assert.deepEqual(reduceStartupState(state, progress("first", "finalizing", 95)), state);
  const advanced = reduceStartupState(state, progress("second", "checkingDirectories", 25));
  assert.deepEqual(reduceStartupState(advanced, progress("second", "initializing", 0)), advanced);
});

test("startup event listener is cleaned up after successful validation", async () => {
  let unlistenCount = 0;
  let received;
  const resourceProgress = [];
  const result = await runStartupAttempt("success", {
    async listen(callback) {
      received = callback;
      return () => { unlistenCount += 1; };
    },
    async checkResources() {},
    async validate(attemptId) {
      received({ attemptId, stage: "finalizing", progress: 95 });
      return report;
    },
  }, new AbortController().signal, (event) => resourceProgress.push(event));

  assert.equal(result, report);
  assert.equal(unlistenCount, 1);
  assert.deepEqual(resourceProgress, [
    { attemptId: "success", stage: "checkingResources", progress: 0 },
    { attemptId: "success", stage: "finalizing", progress: 95 },
  ]);
});

test("startup event listener is cleaned up after validation fails", async () => {
  let unlistenCount = 0;
  await assert.rejects(runStartupAttempt("failure", {
    async listen() {
      return () => { unlistenCount += 1; };
    },
    async checkResources() {},
    async validate() {
      throw { code: "instanceMetadataUnavailable", message: "Retry.", retryable: true };
    },
  }, new AbortController().signal, () => {}));
  assert.equal(unlistenCount, 1);
});

test("cancelled startup ignores late progress and disposes a late event subscription", async () => {
  const controller = new AbortController();
  let resolveListen;
  let unlistenCount = 0;
  let validateCalled = false;
  const attempt = runStartupAttempt("cancelled", {
    listen() {
      return new Promise((resolve) => { resolveListen = resolve; });
    },
    async checkResources() {},
    async validate() {
      validateCalled = true;
      return report;
    },
  }, controller.signal, () => assert.fail("Cancelled startup must ignore progress."));

  controller.abort();
  await assert.rejects(attempt, { name: "AbortError" });
  resolveListen(() => { unlistenCount += 1; });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(validateCalled, false);
  assert.equal(unlistenCount, 1);
});

test("a missing bundled logo prevents startup validation from continuing", async () => {
  let validationCalled = false;
  await assert.rejects(runStartupAttempt("missing-logo", {
    async listen() {
      return () => {};
    },
    async checkResources() {
      throw new Error("Image decode failed.");
    },
    async validate() {
      validationCalled = true;
      return report;
    },
  }, new AbortController().signal, () => {}));
  assert.equal(validationCalled, false);
});

test("the launcher mounts only after startup succeeds and uses the supplied flame asset", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const splash = await readFile(new URL("../src/components/layout/StartupScreen.tsx", import.meta.url), "utf8");
  assert.equal((app.match(/<LauncherApp\s+bootstrap=\{startupState\.report\}/g) ?? []).length, 1);
  assert.match(app, /startupState\.status === "ready" \|\| startupState\.status === "exiting"/);
  assert.match(app, /startupState\.status === "loading" \|\| startupState\.status === "completing" \? presentedStage : "finalizing"/);
  assert.match(splash, /from "\.\.\/\.\.\/assets\/fable-logo\.jpeg"/);
  assert.doesNotMatch(splash, /Fable Launcher<\/|Fable Launcher<\//);
});

test("saved accounts load during native startup without a second initial lookup", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const accountView = await readFile(new URL("../src/components/layout/AddAccountView.tsx", import.meta.url), "utf8");
  const rustStartup = await readFile(new URL("../src-tauri/src/startup.rs", import.meta.url), "utf8");
  const backgroundServices = await readFile(new URL("../src-tauri/src/background_services.rs", import.meta.url), "utf8");
  assert.match(app, /useState<AccountState>\(bootstrap\.accountState\)/);
  assert.equal((app.match(/invoke<AccountState>\("get_account_state"\)/g) ?? []).length, 1);
  const accountRefreshStart = app.indexOf("accountRefreshRef.current =");
  const accountRefreshEnd = app.indexOf("}, []);", accountRefreshStart);
  assert.notEqual(accountRefreshStart, -1);
  assert.notEqual(accountRefreshEnd, -1);
  assert.doesNotMatch(app.slice(accountRefreshStart, accountRefreshEnd), /^\s*void refreshAccounts\(\);/m);
  assert.doesNotMatch(app, /window\.setInterval\(refreshAccounts/);
  assert.match(backgroundServices, /ACCOUNT_REFRESH_INTERVAL: Duration = Duration::from_secs\(120\)/);
  assert.match(backgroundServices, /auth::get_account_state/);
  assert.match(app, /account-state-updated/);
  assert.doesNotMatch(accountView, /Checking saved accounts\.\.\./);
  assert.match(rustStartup, /timeout\(\s*Duration::from_secs\(30\),\s*crate::auth::get_account_state/);
  assert.match(rustStartup, /Saved account check (?:failed|timed out) during startup/);
  assert.ok(rustStartup.indexOf('"loadingConfiguration"') < rustStartup.indexOf("read_launcher_config_at_for_startup"));
  assert.ok(rustStartup.indexOf('"loadingInstances"') < rustStartup.indexOf("instances::ensure_default_instances"));
  assert.ok(rustStartup.indexOf('"checkingAccounts"') < rustStartup.indexOf("crate::auth::get_account_state"));
});

test("a fast successful startup keeps the splash for its minimum and completes both transitions", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  let exitCount = 0;
  let readyCount = 0;
  const presentation = presentStartupSuccess(
    0,
    controller.signal,
    () => { exitCount += 1; },
    () => { readyCount += 1; },
    false,
    clock,
  );

  assert.deepEqual(clock.pendingDurations(), [STARTUP_PROGRESS_COMPLETION_MS, MIN_SPLASH_DISPLAY_MS]);
  clock.advanceBy(STARTUP_PROGRESS_COMPLETION_MS);
  await flushMicrotasks();
  assert.equal(exitCount, 0);
  clock.advanceBy(MIN_SPLASH_DISPLAY_MS - STARTUP_PROGRESS_COMPLETION_MS);
  await flushMicrotasks();
  assert.equal(exitCount, 1);
  assert.equal(readyCount, 0);
  assert.deepEqual(clock.pendingDurations(), [STARTUP_EXIT_TRANSITION_MS]);
  clock.advanceBy(STARTUP_EXIT_TRANSITION_MS);
  await presentation;
  assert.equal(readyCount, 1);
});

test("required startup lasting beyond ten seconds stays visible and transitions without an extra delay", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  let resolveValidation;
  let exitCount = 0;
  let readyCount = 0;
  const validation = new Promise((resolve) => { resolveValidation = resolve; });
  const flow = runStartupAttempt("slow", {
    async listen() { return () => {}; },
    async checkResources() {},
    validate() { return validation; },
  }, controller.signal, () => {}).then((validatedReport) => {
    return presentStartupSuccess(
      0,
      controller.signal,
      () => { exitCount += 1; },
      () => { readyCount += 1; },
      false,
      clock,
    ).then(() => validatedReport);
  });

  await flushMicrotasks();
  clock.advanceBy(10_000);
  await flushMicrotasks();
  assert.equal(exitCount, 0);
  resolveValidation(report);
  await flushMicrotasks();
  assert.equal(exitCount, 0);
  assert.deepEqual(clock.pendingDurations(), [STARTUP_PROGRESS_COMPLETION_MS]);
  clock.advanceBy(STARTUP_PROGRESS_COMPLETION_MS);
  await flushMicrotasks();
  assert.equal(exitCount, 1);
  assert.equal(readyCount, 0);
  clock.advanceBy(STARTUP_EXIT_TRANSITION_MS);
  assert.equal(await flow, report);
  assert.equal(readyCount, 1);
});

test("a delayed account lookup keeps its account status active until the result is known", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  const shown = [];
  let state = createStartupState("delayed-account");
  const presenter = new StartupStatusPresenter(
    "initializing",
    (stage) => shown.push(stage),
    controller.signal,
    clock,
  );
  let emitProgress;
  let resolveAccountLookup;
  const startup = runStartupAttempt("delayed-account", {
    async listen(callback) {
      emitProgress = callback;
      return () => {};
    },
    async checkResources() {},
    validate() {
      emitProgress({ attemptId: "delayed-account", stage: "checkingAccounts", progress: 90 });
      return new Promise((resolve) => { resolveAccountLookup = resolve; });
    },
  }, controller.signal, (event) => {
    presenter.push(event.stage);
    state = reduceStartupState(state, { type: "progress", event });
  });

  await flushMicrotasks();
  assert.equal(state.status, "loading");
  for (let index = 0; index < 3; index += 1) {
    clock.advanceBy(STARTUP_STATUS_MIN_DISPLAY_MS);
    await flushMicrotasks();
  }
  assert.ok(shown.includes("checkingAccounts"));
  assert.equal(shown[shown.length - 1], "checkingAccounts");
  clock.advanceBy(10_000);
  await flushMicrotasks();
  assert.equal(state.status, "loading");
  assert.equal(shown[shown.length - 1], "checkingAccounts");

  resolveAccountLookup({ ...report, accountState: { accounts: [], activeAccountId: null } });
  const result = await startup;
  presenter.push("finalizing");
  const presentation = presenter.finish();
  await flushMicrotasks();
  clock.advanceBy(STARTUP_STATUS_MIN_DISPLAY_MS);
  await presentation;
  state = reduceStartupState(state, { type: "success", attemptId: "delayed-account", report: result });
  assert.equal(state.status, "completing");
  assert.deepEqual(result.accountState, { accounts: [], activeAccountId: null });
  assert.equal(shown[shown.length - 1], "finalizing");
});

test("optional update failure is returned without blocking account selection or startup completion", async () => {
  const failedUpdateReport = {
    ...report,
    accountState: { accounts: [], activeAccountId: null },
    updateStatus: { status: "warning", message: "Update check was unavailable; continuing offline." },
  };
  const result = await runStartupAttempt("optional-update-failure", {
    async listen() { return () => {}; },
    async checkResources() {},
    async validate() { return failedUpdateReport; },
  }, new AbortController().signal, () => {});

  assert.equal(result.updateStatus.status, "warning");
  assert.deepEqual(result.accountState, { accounts: [], activeAccountId: null });
});

test("a critical startup failure bypasses success presentation and its delays", async () => {
  const controller = new AbortController();
  const clock = new FakeStartupClock();
  let state = createStartupState("failure");
  let presentationStarted = false;
  const flow = runStartupAttempt("failure", {
    async listen() { return () => {}; },
    async checkResources() {},
    async validate() {
      throw { code: "instanceMetadataUnavailable", message: "Retry.", retryable: true };
    },
  }, controller.signal, () => {}).then((validatedReport) => {
    presentationStarted = true;
    return presentStartupSuccess(
      0,
      controller.signal,
      () => {},
      () => {},
      false,
      clock,
    ).then(() => validatedReport);
  }).catch((error) => {
    state = reduceStartupState(state, { type: "failure", attemptId: "failure", failure: error });
  });
  await flow;
  assert.equal(presentationStarted, false);
  assert.equal(state.status, "error");
  if (state.status === "error") assert.equal(state.failure.code, "instanceMetadataUnavailable");
  assert.deepEqual(clock.pendingDurations(), []);
});

test("reduced motion skips animation delays but keeps the minimum splash duration", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  let exitCount = 0;
  let readyCount = 0;
  const presentation = presentStartupSuccess(
    0,
    controller.signal,
    () => { exitCount += 1; },
    () => { readyCount += 1; },
    true,
    clock,
  );
  assert.deepEqual(clock.pendingDurations(), [MIN_SPLASH_DISPLAY_MS]);
  clock.advanceBy(MIN_SPLASH_DISPLAY_MS);
  await presentation;
  assert.equal(exitCount, 1);
  assert.equal(readyCount, 1);
});

test("retry resets progress and deferred Strict Mode attempts do not duplicate initialization", async () => {
  let state = reduceStartupState(createStartupState("first"), progress("first", "loadingInstances", 80));
  state = reduceStartupState(state, {
    type: "failure",
    attemptId: "first",
    failure: { code: "configurationMalformed", message: "Retry.", retryable: true },
  });
  state = reduceStartupState(state, { type: "retry", attemptId: "second" });
  assert.deepEqual(state, { status: "loading", attemptId: "second", stage: "checkingUpdates", progress: 0 });

  const first = new AbortController();
  const second = new AbortController();
  let initializationCount = 0;
  const firstAttempt = startStartupAttemptAfterCommit(first.signal, async () => { initializationCount += 1; });
  const secondAttempt = startStartupAttemptAfterCommit(second.signal, async () => { initializationCount += 1; });
  first.abort();
  await Promise.all([firstAttempt, secondAttempt]);
  assert.equal(initializationCount, 1);
});

test("cancelling success presentation clears timers and suppresses stale phase changes", async () => {
  const clock = new FakeStartupClock();
  const controller = new AbortController();
  let exitCount = 0;
  let readyCount = 0;
  const presentation = presentStartupSuccess(
    0,
    controller.signal,
    () => { exitCount += 1; },
    () => { readyCount += 1; },
    false,
    clock,
  );
  controller.abort();
  await assert.rejects(presentation, { name: "AbortError" });
  assert.deepEqual(clock.pendingDurations(), []);
  assert.equal(exitCount, 0);
  assert.equal(readyCount, 0);
});

test("startup styling animates the logo, progress, and exit while honoring reduced motion", async () => {
  const css = await readFile(new URL("../src/components/layout/StartupScreen.css", import.meta.url), "utf8");
  const appCss = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  const rust = await readFile(new URL("../src-tauri/src/startup.rs", import.meta.url), "utf8");
  assert.match(css, /animation: startup-logo-fade-in/);
  assert.match(css, /transition: width 320ms/);
  assert.match(css, /startup-screen-exiting[\s\S]*?opacity: 0/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(appCss, /startup-launcher-fade-in/);
  assert.doesNotMatch(rust, /emit_progress\(&app, &attempt_id, "complete", 100\)/);
  assert.match(rust, /prepare_startup_directories\(&data_directory\)/);
  assert.match(rust, /read_launcher_config_at\(/);
  assert.match(rust, /validate_config_preferences\(&config\)/);
  assert.match(rust, /instances::get_instances\(app\.clone\(\)\)/);
});

test("Microsoft OAuth starts only from the explicit account sign-in action", async () => {
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const accountView = await readFile(new URL("../src/components/layout/AddAccountView.tsx", import.meta.url), "utf8");
  const auth = await readFile(new URL("../src-tauri/src/auth.rs", import.meta.url), "utf8");
  const appComponentStart = app.indexOf("function App()");
  const startupEffectStart = app.indexOf("useEffect(() => {", appComponentStart);
  const startupEffectEnd = app.indexOf("  }, [attempt]);", startupEffectStart);
  const signInStart = app.indexOf("const beginMicrosoftSignIn = () => {");
  const signInEnd = app.indexOf("\n  };", signInStart);

  assert.notEqual(startupEffectStart, -1);
  assert.notEqual(startupEffectEnd, -1);
  assert.doesNotMatch(app.slice(startupEffectStart, startupEffectEnd), /microsoft_sign_in|openUrl|window\.open/);
  assert.match(app.slice(signInStart, signInEnd), /invoke<AccountState>\("microsoft_sign_in"\)/);
  assert.match(app, /onMicrosoft=\{\(\) => \{ setAddAccountOpen\(false\); beginMicrosoftSignIn\(\); \}\}/);
  assert.match(accountView, /className=\{`account-selector-option microsoft\$\{profileLimitReached \? " is-profile-limit" : ""\}`\}/);
  assert.match(accountView, /onClick=\{\(\) => profileLimitReached \? onProfileLimitReached\(\) : onMicrosoft\(\)\}/);
  assert.doesNotMatch(accountView, / disabled=\{[^}]*profileLimitReached[^}]*\}/);
  assert.match(auth, /open::that_detached\(authorization_url\.as_str\(\)\)/);
});

test("account selector shows external legal links without submitting an account form", async () => {
  const accountView = await readFile(new URL("../src/components/layout/AddAccountView.tsx", import.meta.url), "utf8");
  assert.match(accountView, /<Trans[\s\S]*?i18nKey="accountSelector\.legalNotice"/);
  assert.match(accountView, /href="https:\/\/fablelauncher\.lol\/terms"/);
  assert.match(accountView, /href="https:\/\/fablelauncher\.lol\/privacy"/);
  assert.equal((accountView.match(/openUrl\("https:\/\/fablelauncher\.lol\/(?:terms|privacy)"\)/g) ?? []).length, 2);
  assert.equal((accountView.match(/onClick=\{\(event\) => \{\s*event\.preventDefault\(\);\s*void openUrl\(/g) ?? []).length, 2);
  assert.match(accountView, /querySelectorAll<HTMLElement>\("button:not\(:disabled\), a\[href\]"\)/);
  assert.doesNotMatch(accountView, /<form\b/);
});
