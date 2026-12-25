// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

let scrollRestorationModule = null;
try {
  scrollRestorationModule = await import("../src/features/gameplay/scrollRestoration.ts");
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
}

function installResizeObserver(callbacks) {
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) {
      callbacks.push(callback);
    }

    observe() {}
    disconnect() {}
  };
  return () => {
    if (previous === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = previous;
  };
}

function createScrollableElement(initialScrollHeight, clientHeight) {
  let scrollTop = 0;
  const listeners = new Map();
  return {
    firstElementChild: {},
    clientHeight,
    scrollHeight: initialScrollHeight,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value) {
      scrollTop = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
    },
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
    dispatch(type) {
      listeners.get(type)?.();
    },
  };
}

test("main scroll restoration retries after asynchronous page content expands", () => {
  const restoreMainScrollPosition = scrollRestorationModule?.restoreMainScrollPosition;
  assert.equal(typeof restoreMainScrollPosition, "function");

  const callbacks = [];
  const restoreResizeObserver = installResizeObserver(callbacks);
  try {
    const main = createScrollableElement(800, 600);
    restoreMainScrollPosition(main, 500);
    assert.equal(main.scrollTop, 200);

    main.scrollHeight = 1200;
    callbacks[0]();
    assert.equal(main.scrollTop, 500);
  } finally {
    restoreResizeObserver();
  }
});

test("user input cancels a pending scroll restoration", { skip: !scrollRestorationModule }, () => {
  const callbacks = [];
  const restoreResizeObserver = installResizeObserver(callbacks);
  try {
    const main = createScrollableElement(800, 600);
    scrollRestorationModule.restoreMainScrollPosition(main, 500);
    main.dispatch("wheel");

    main.scrollHeight = 1200;
    callbacks[0]();
    assert.equal(main.scrollTop, 200);
  } finally {
    restoreResizeObserver();
  }
});
