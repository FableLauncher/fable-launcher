// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const topBarSource = readFileSync(new URL("../src/components/layout/TopBar.tsx", import.meta.url), "utf8");
const accountPopoverSource = readFileSync(new URL("../src/components/layout/AccountPopover.tsx", import.meta.url), "utf8");
const motionCss = readFileSync(new URL("../src/features/motion/foundation.css", import.meta.url), "utf8");
const themeCss = readFileSync(new URL("../src/fable-theme.css", import.meta.url), "utf8");
const profileSwitchSource = readFileSync(new URL("../src/features/accounts/profileSwitch.ts", import.meta.url), "utf8");
const profileSwitchOverlayPath = new URL("../src/components/layout/ProfileSwitchOverlay.tsx", import.meta.url);
const profileSwitchOverlaySource = existsSync(profileSwitchOverlayPath) ? readFileSync(profileSwitchOverlayPath, "utf8") : "";
const profileSwitchModule = await import("../src/features/accounts/profileSwitch.ts").catch(() => null);
const createProfileSwitchRunner = profileSwitchModule?.createProfileSwitchRunner;

test("existing-account selection uses a single-flight profile switch runner", () => {
  const selection = appSource.slice(appSource.indexOf("const selectAccount = async"), appSource.indexOf("const requestAccountRemoval"));
  const operationStart = selection.indexOf("profileSwitchRunner.run(async () =>");
  const invokeIndex = selection.indexOf('await invoke<AccountState>("select_account"', operationStart);
  const commitIndex = selection.indexOf("setAccountState(state)", invokeIndex);
  const operationEnd = selection.indexOf("}, (pending) =>", commitIndex);

  assert.ok(operationStart >= 0);
  assert.ok(invokeIndex > operationStart);
  assert.ok(commitIndex > invokeIndex && commitIndex < operationEnd);
  assert.match(selection, /catch \(error\)[\s\S]*showToast/);
  assert.match(profileSwitchSource, /finally/);
});

test("account selection presents a modal full-window Loading profile overlay", () => {
  assert.ok(/<ProfileSwitchOverlay[\s\S]*presence=\{profileSwitchPresence\}/.test(appSource), "LauncherApp renders the profile overlay");
  assert.ok(/inert=\{profileSwitchPresence\.isPresent/.test(appSource), "the launcher shell is inert while the overlay is present");
  assert.ok(/aria-hidden=\{profileSwitchPresence\.isPresent/.test(appSource), "the launcher shell is hidden from assistive technology");
  assert.ok(/Loading profile\.\.\./.test(profileSwitchOverlaySource), "the overlay includes the requested loading message");
  assert.ok(/role="dialog"/.test(profileSwitchOverlaySource) && /aria-modal="true"/.test(profileSwitchOverlaySource), "the overlay is announced as modal");
  assert.ok(/\.profile-switch-overlay[\s\S]*backdrop-filter:\s*blur\(/.test(themeCss), "the overlay blurs the launcher behind it");
  assert.ok(/\.profile-switch-overlay[\s\S]*rgba\(0,\s*0,\s*0,/.test(themeCss), "the overlay darkens the launcher behind it");
  assert.ok(/event\.key === "Tab"[\s\S]*event\.preventDefault\(\)/.test(profileSwitchOverlaySource), "keyboard focus stays in the modal overlay");
  const closeIndex = accountPopoverSource.indexOf("onClose();", accountPopoverSource.indexOf("const chooseAccount"));
  const selectIndex = accountPopoverSource.indexOf("onSelectAccount(`account-select:", closeIndex);
  assert.ok(closeIndex >= 0 && selectIndex > closeIndex, "the dropdown closes before account selection starts");
});

test("profile switching appearance uses shared motion and respects reduced motion", () => {
  assert.ok(/\.profile-switch-overlay[\s\S]*--fable-motion-duration-normal/.test(themeCss), "overlay transitions use shared duration tokens");
  assert.ok(/\.profile-switch-spinner[\s\S]*profile-switch-spin/.test(themeCss), "spinner uses the existing profile animation");
  assert.ok(/\.profile-switch-overlay\[data-reduced-motion="true"\][\s\S]*animation:\s*none/.test(themeCss), "launcher reduced-motion preference stops the spinner");
  assert.ok(/\.profile-switch-overlay\[data-animation-intensity="off"\][\s\S]*animation:\s*none/.test(themeCss), "animation intensity off stops the spinner");
  assert.ok(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.profile-switch-overlay[\s\S]*animation:\s*none/.test(themeCss), "OS reduced-motion preference stops the spinner");
  assert.ok(motionCss.includes("--fable-motion-duration-normal"), "motion foundation defines the shared duration");
});

test("fast profile switches keep the overlay pending until its 2-second minimum elapses", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const waits = [];
  const runner = createProfileSwitchRunner({
    minimumVisibleMs: 2000,
    wait: (durationMs) => new Promise((resolve) => waits.push({ durationMs, resolve })),
  });
  const pendingStates = [];
  let resolveOperation;
  let operationStarted = false;
  const switched = runner.run(
    () => {
      operationStarted = true;
      return new Promise((resolve) => { resolveOperation = resolve; });
    },
    (pending) => pendingStates.push(pending),
  );

  assert.deepEqual(waits.map(({ durationMs }) => durationMs), [2000]);
  assert.equal(operationStarted, true);
  assert.deepEqual(pendingStates, [true]);
  resolveOperation("account-b");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(runner.isPending(), true);
  assert.deepEqual(pendingStates, [true]);

  waits[0].resolve();
  assert.deepEqual(await switched, { status: "completed", value: "account-b" });
  assert.deepEqual(pendingStates, [true, false]);
});

test("slow profile switches remain pending after the 2-second minimum until the operation completes", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const waits = [];
  const runner = createProfileSwitchRunner({
    minimumVisibleMs: 2000,
    wait: (durationMs) => new Promise((resolve) => waits.push({ durationMs, resolve })),
  });
  const pendingStates = [];
  let resolveOperation;
  const switched = runner.run(
    () => new Promise((resolve) => { resolveOperation = resolve; }),
    (pending) => pendingStates.push(pending),
  );

  assert.deepEqual(waits.map(({ durationMs }) => durationMs), [2000]);
  waits[0].resolve();
  await Promise.resolve();
  assert.equal(runner.isPending(), true);
  assert.deepEqual(pendingStates, [true]);

  resolveOperation("account-b");
  assert.deepEqual(await switched, { status: "completed", value: "account-b" });
  assert.deepEqual(pendingStates, [true, false]);
});

test("profile switch runner shows pending across an asynchronous success and dismisses afterward", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const runner = createProfileSwitchRunner();
  const pendingStates = [];
  const events = [];
  let resolveOperation;
  const operation = new Promise((resolve) => { resolveOperation = resolve; });

  const switchPromise = runner.run(async () => {
    const value = await operation;
    events.push(`commit:${value}`);
    return value;
  }, (pending) => {
    events.push(pending ? "pending" : "idle");
    pendingStates.push(pending);
  });
  assert.equal(runner.isPending(), true);
  assert.deepEqual(pendingStates, [true]);
  assert.deepEqual(events, ["pending"]);

  resolveOperation("account-b");
  assert.deepEqual(await switchPromise, { status: "completed", value: "account-b" });
  assert.deepEqual(pendingStates, [true, false]);
  assert.deepEqual(events, ["pending", "commit:account-b", "idle"]);
  assert.equal(runner.isPending(), false);
});

test("profile switch with immediate completion still publishes and clears pending state", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const runner = createProfileSwitchRunner();
  const pendingStates = [];

  const result = await runner.run(() => Promise.resolve("account-b"), (pending) => pendingStates.push(pending));

  assert.deepEqual(result, { status: "completed", value: "account-b" });
  assert.deepEqual(pendingStates, [true, false]);
});

test("profile switch runner rejects overlapping requests without allowing a stale selection", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const runner = createProfileSwitchRunner();
  let resolveFirst;
  let secondOperationCalls = 0;
  const firstOperation = new Promise((resolve) => { resolveFirst = resolve; });

  const first = runner.run(() => firstOperation, () => undefined);
  const second = await runner.run(() => {
    secondOperationCalls += 1;
    return Promise.resolve("account-c");
  }, () => undefined);

  assert.deepEqual(second, { status: "busy" });
  assert.equal(secondOperationCalls, 0);
  resolveFirst("account-b");
  assert.deepEqual(await first, { status: "completed", value: "account-b" });
});

test("profile switch failure clears pending state and permits a later retry", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const runner = createProfileSwitchRunner();
  const pendingStates = [];
  const failure = new Error("selection failed");

  const failedSwitch = runner.run(() => Promise.reject(failure), (pending) => pendingStates.push(pending));
  await assert.rejects(failedSwitch, failure);
  assert.equal(runner.isPending(), false);
  assert.deepEqual(pendingStates, [true, false]);

  const retry = await runner.run(() => Promise.resolve("account-a"), (pending) => pendingStates.push(pending));
  assert.deepEqual(retry, { status: "completed", value: "account-a" });
  assert.equal(runner.isPending(), false);
});

test("profile switch publishes pending before starting the account operation", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const runner = createProfileSwitchRunner();
  const events = [];
  let resolveOperation;
  const operation = new Promise((resolve) => { resolveOperation = resolve; });

  const switchPromise = runner.run(() => {
    events.push("operation");
    return operation;
  }, (pending) => events.push(pending ? "pending" : "idle"));
  const eventsBeforeResolution = [...events];
  resolveOperation("account-b");

  assert.deepEqual(await switchPromise, { status: "completed", value: "account-b" });
  assert.deepEqual(eventsBeforeResolution, ["pending", "operation"]);
  assert.deepEqual(events, ["pending", "operation", "idle"]);
});

test("profile switch failure remains pending through the minimum and then clears", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const waits = [];
  const runner = createProfileSwitchRunner({
    minimumVisibleMs: 2000,
    wait: (durationMs) => new Promise((resolve) => waits.push({ durationMs, resolve })),
  });
  const pendingStates = [];
  const failure = new Error("selection failed");
  const switched = runner.run(() => Promise.reject(failure), (pending) => pendingStates.push(pending));
  const rejected = assert.rejects(switched, failure);

  await Promise.resolve();
  assert.equal(runner.isPending(), true);
  assert.deepEqual(pendingStates, [true]);
  waits[0].resolve();
  await rejected;
  assert.equal(runner.isPending(), false);
  assert.deepEqual(pendingStates, [true, false]);
});

test("unmount abort clears the minimum timer and suppresses stale pending updates", async () => {
  assert.equal(typeof createProfileSwitchRunner, "function");
  const controller = new AbortController();
  let delaySignal;
  let resolveOperation;
  const runner = createProfileSwitchRunner({
    minimumVisibleMs: 2000,
    wait: (_durationMs, signal) => new Promise((resolve) => {
      delaySignal = signal;
      signal.addEventListener("abort", resolve, { once: true });
    }),
  });
  const pendingStates = [];
  const switched = runner.run(
    () => new Promise((resolve) => { resolveOperation = resolve; }),
    (pending) => pendingStates.push(pending),
    controller.signal,
  );

  controller.abort();
  resolveOperation("account-b");
  assert.deepEqual(await switched, { status: "aborted" });
  assert.equal(delaySignal.aborted, true);
  assert.equal(runner.isPending(), false);
  assert.deepEqual(pendingStates, [true]);
});