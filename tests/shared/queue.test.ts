// Tests for running jobs one at a time.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { serialQueue } from "../../src/shared/queue.ts";

test("overlapping jobs run one after another in arrival order", async () => {
  const enqueue = serialQueue();
  const events: string[] = [];
  let release = () => {};
  enqueue(async () => {
    events.push("first start");
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    events.push("first end");
  });
  enqueue(async () => {
    events.push("second start");
  });
  await turn();
  assert.deepEqual(events, ["first start"]);
  release();
  await turn();
  await turn();
  assert.deepEqual(events, ["first start", "first end", "second start"]);
});

test("a job after a rejected one still runs", async () => {
  const enqueue = serialQueue();
  const events: string[] = [];
  enqueue(async () => {
    throw new Error("failed");
  });
  enqueue(async () => {
    events.push("second");
  });
  await turn();
  await turn();
  assert.deepEqual(events, ["second"]);
});
