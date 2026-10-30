import assert from "node:assert/strict";
import test from "node:test";
import { INNO_NOTIFICATION_COUNTDOWN_SECONDS, nextInnoCountdown } from "../src/features/updates/innoNotification.ts";

test("Inno notification does not start an automatic installer countdown", () => {
  assert.equal(INNO_NOTIFICATION_COUNTDOWN_SECONDS, 0);
  assert.equal(nextInnoCountdown(0), 0);
  assert.equal(nextInnoCountdown(5), 0);
});
