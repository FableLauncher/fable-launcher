// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { claimEscapeKeydown } from "../src/components/ui/escape.ts";

function createKeyEvent(key, repeat = false) {
  const event = new Event("keydown", { cancelable: true });
  Object.defineProperties(event, {
    key: { value: key },
    repeat: { value: repeat },
  });
  return event;
}

test("Escape dismisses only the topmost overlay and ignores held-key repeats", () => {
  const target = new EventTarget();
  let popoverOpen = true;
  let parentOpen = true;
  const handlePopoverEscape = (event) => {
    if (!claimEscapeKeydown(event)) return;
    popoverOpen = false;
    target.removeEventListener("keydown", handlePopoverEscape);
  };
  const handleParentEscape = (event) => {
    if (claimEscapeKeydown(event)) parentOpen = false;
  };
  target.addEventListener("keydown", handlePopoverEscape);
  target.addEventListener("keydown", handleParentEscape);

  const firstPress = createKeyEvent("Escape");
  target.dispatchEvent(firstPress);
  assert.equal(firstPress.defaultPrevented, true);
  assert.equal(popoverOpen, false);
  assert.equal(parentOpen, true);

  const heldRepeat = createKeyEvent("Escape", true);
  target.dispatchEvent(heldRepeat);
  assert.equal(heldRepeat.defaultPrevented, true);
  assert.equal(parentOpen, true);

  target.dispatchEvent(createKeyEvent("Escape"));
  assert.equal(parentOpen, false);
});

test("non-Escape and already-claimed key events are not dismissed", () => {
  const nonEscape = createKeyEvent("Enter");
  assert.equal(claimEscapeKeydown(nonEscape), false);
  assert.equal(nonEscape.defaultPrevented, false);

  const alreadyClaimed = createKeyEvent("Escape");
  alreadyClaimed.preventDefault();
  assert.equal(claimEscapeKeydown(alreadyClaimed), false);
  assert.equal(alreadyClaimed.defaultPrevented, true);
});

test("restoring overlay focus ignores disconnected and disabled targets", async () => {
  const { restoreFocus } = await import("../src/components/ui/escape.ts");
  assert.equal(typeof restoreFocus, "function");

  const calls = [];
  restoreFocus({
    isConnected: true,
    matches: () => false,
    focus: (options) => calls.push(options),
  });
  restoreFocus({
    isConnected: false,
    matches: () => false,
    focus: () => calls.push("disconnected"),
  });
  restoreFocus({
    isConnected: true,
    matches: () => true,
    focus: () => calls.push("disabled"),
  });

  assert.deepEqual(calls, [{ preventScroll: true }]);
});
