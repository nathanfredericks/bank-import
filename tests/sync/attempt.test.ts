// Tests for one sync's lifecycle: MFA prompts, timeouts, cancel and commands.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import {
  Attempt,
  CHECK_YNAB,
  IMPORT_TIMEOUT_MS,
} from "../../src/sync/attempt.ts";
import { ConnectionError } from "../../src/banks/connection-errors.ts";
import type { Status } from "../../src/shared/connection-status.ts";

test("an owner start runs once and the submitted code is never published", async () => {
  let starts = 0;
  let fetches = 0;
  const seen: Status[] = [];
  const attempt = new Attempt({
    bank: "eq-bank",
    run: async (flow) => {
      starts++;
      await flow.code("Email");
      flow.connected();
      fetches++;
      return { preview: true };
    },
    publish: (status) => seen.push(status),
  });
  const start = { type: "start" as const, attempt: "", revision: 0 };
  attempt.command(start);
  attempt.command(start);
  await turn();
  assert.equal(starts, 1);
  assert.equal(seen.at(-1)?.phase, "code");
  const code = {
    type: "submit" as const,
    attempt: attempt.state.attempt,
    revision: attempt.state.revision,
    value: "123456",
  };
  attempt.command(code);
  attempt.command(code);
  await turn();
  assert.equal(fetches, 1);
  assert.equal(attempt.state.phase, "done");
  assert.equal(attempt.state.preview, true);
  assert.ok(!JSON.stringify(seen).includes(code.value));
});

test("a timed out challenge suppresses later scheduled codes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempt = new Attempt({
    bank: "rogers-bank",
    run: async (flow) => {
      await flow.code("Email");
    },
    publish: () => {},
  });
  attempt.start("schedule");
  t.mock.timers.tick(300_000);
  await turn();
  assert.equal(attempt.state.phase, "expired");
  const id = attempt.state.attempt;
  attempt.start("schedule");
  assert.equal(attempt.state.attempt, id);
});

test("a rejected login stays paused across a restart", async () => {
  const attempt = new Attempt({
    bank: "nbdb",
    run: async () => {
      throw new ConnectionError("credentials", "Check your saved login.");
    },
    publish: () => {},
  });
  attempt.start("schedule");
  await turn();
  const restarted = new Attempt({
    bank: "nbdb",
    run: async () => assert.fail("unexpected login"),
    publish: () => {},
    saved: attempt.state,
  });
  restarted.start("schedule");
  assert.equal(restarted.state.phase, "failed");
  assert.equal(restarted.state.attempt, attempt.state.attempt);
});

test("choose and code answers are accepted only when valid", async () => {
  let method = "";
  let code = "";
  const attempt = new Attempt({
    bank: "bmo",
    run: async (flow) => {
      method = await flow.choose(["Email", "Text"]);
      code = await flow.code(method);
      flow.connected();
    },
    publish: () => {},
  });
  attempt.start("owner");
  await turn();
  const answer = (value: string) =>
    attempt.command({
      type: "submit",
      attempt: attempt.state.attempt,
      revision: attempt.state.revision,
      value,
    });
  const phase = (): Status["phase"] => attempt.state.phase;
  assert.equal(phase(), "choose");
  answer("Carrier pigeon");
  assert.equal(phase(), "choose");
  answer("Text");
  await turn();
  assert.equal(phase(), "code");
  answer("12 34");
  assert.equal(phase(), "code");
  answer("1234");
  await turn();
  assert.deepEqual([method, code, phase()], ["Text", "1234", "done"]);
});

test("canceling before the bank connects ends the attempt as canceled", async () => {
  const attempt = new Attempt({
    bank: "eq-bank",
    run: async (flow) => {
      await flow.code("Email");
    },
    publish: () => {},
  });
  attempt.start("owner");
  await turn();
  attempt.command({
    type: "cancel",
    attempt: attempt.state.attempt,
    revision: attempt.state.revision,
  });
  await turn();
  assert.equal(attempt.state.phase, "canceled");
});

test("an owner answer after the challenge expired is ignored", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempt = new Attempt({
    bank: "eq-bank",
    run: async (flow) => {
      await flow.code("Email");
    },
    publish: () => {},
  });
  attempt.start("owner");
  await turn();
  const late = {
    type: "submit" as const,
    attempt: attempt.state.attempt,
    revision: attempt.state.revision,
    value: "1234",
  };
  t.mock.timers.tick(300_000);
  await turn();
  assert.equal(attempt.state.phase, "expired");
  const revision = attempt.state.revision;
  attempt.command(late);
  assert.equal(attempt.state.revision, revision);
});

test("an attempt interrupted by a restart is saved as failed and needs the owner", () => {
  const first = new Attempt({
    bank: "nbdb",
    run: async () => {},
    publish: () => {},
  });
  const saved = { ...first.state, phase: "code" as const, method: "Email" };
  const restarted = new Attempt({
    bank: "nbdb",
    run: async () => {},
    publish: () => {},
    saved,
  });
  assert.equal(restarted.state.phase, "failed");
  assert.equal(restarted.state.attention, true);
});

test("a slow YNAB import ends done, not as the bank taking too long", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let aborted = true;
  const attempt = new Attempt({
    bank: "rogers-bank",
    run: async (flow) => {
      flow.connected();
      flow.importing();
      await new Promise((resolve) => setTimeout(resolve, 180_000));
      aborted = flow.signal.aborted;
      return { preview: false };
    },
    publish: () => {},
  });
  attempt.start("schedule");
  t.mock.timers.tick(180_000);
  await turn();
  assert.equal(aborted, false);
  assert.equal(attempt.state.phase, "done");
  assert.equal(attempt.state.message, "Import complete");
});

test("a YNAB import that never answers fails as incomplete", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempt = new Attempt({
    bank: "rogers-bank",
    run: async (flow) => {
      flow.connected();
      flow.importing();
      await new Promise((_, reject) =>
        flow.signal.addEventListener("abort", () => reject(flow.signal.reason)),
      );
    },
    publish: () => {},
  });
  attempt.start("schedule");
  t.mock.timers.tick(IMPORT_TIMEOUT_MS);
  await turn();
  assert.equal(attempt.state.phase, "failed");
  assert.equal(attempt.state.problem, "incomplete");
  assert.equal(attempt.state.message, CHECK_YNAB);
});
