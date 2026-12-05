// Tests for when a scheduled sync is due.
import assert from "node:assert/strict";
import test from "node:test";
import { questradeDue } from "../../src/sync/scheduled-sync.ts";

test("Questrade is due only at 16:00 New York on weekdays", () => {
  assert.equal(questradeDue(new Date("2026-11-27T21:05:00Z")), true); // Fri 16:05 EST
  assert.equal(questradeDue(new Date("2026-07-10T20:00:00Z")), true); // Fri 16:00 EDT
  assert.equal(questradeDue(new Date("2026-11-27T20:05:00Z")), false); // Fri 15:05 EST
  assert.equal(questradeDue(new Date("2026-11-28T21:05:00Z")), false); // Sat
  assert.equal(questradeDue(new Date("2026-11-29T21:05:00Z")), false); // Sun
});
