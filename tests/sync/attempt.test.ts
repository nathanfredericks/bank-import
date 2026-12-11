// Tests for one sync's lifecycle: MFA prompts, timeouts, cancel and commands.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import {
  Attempt,
  CHECK_YNAB,
  IMPORT_TIMEOUT_MS,
  SEAT_TIMEOUT_MS,
} from "../../src/sync/attempt.ts";
import { ConnectionError } from "../../src/banks/connection-errors.ts";
import { failures, fillBank, outcomes } from "../../src/shared/messages.ts";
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
  assert.equal(attempt.state.message, outcomes.imported);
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
  assert.equal(attempt.state.message, fillBank(CHECK_YNAB, "Rogers Bank"));
});

test("waiting for the browser seat does not trip the bank timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let aborted = true;
  const attempt = new Attempt({
    bank: "rogers-bank",
    run: async (flow) => {
      flow.progress("waitingForBrowser");
      await new Promise((resolve) => setTimeout(resolve, 180_000));
      flow.progress("opening");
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
  assert.equal(attempt.state.message, outcomes.imported);
});

test("waiting too long for the browser seat fails as browser busy", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempt = new Attempt({
    bank: "rogers-bank",
    run: async (flow) => {
      flow.progress("waitingForBrowser");
      await new Promise((_, reject) =>
        flow.signal.addEventListener("abort", () => reject(flow.signal.reason)),
      );
    },
    publish: () => {},
  });
  attempt.start("schedule");
  t.mock.timers.tick(SEAT_TIMEOUT_MS);
  await turn();
  assert.equal(attempt.state.phase, "failed");
  assert.equal(attempt.state.problem, "unavailable");
  assert.equal(attempt.state.message, failures.browserBusy);
});

// Runs one owner-started sync to the end, answering the bank's code request if it asks.
async function finishedSync(attempt: Attempt) {
  attempt.start("owner");
  await turn();
  if (attempt.state.phase === "code") {
    const { attempt: id, revision } = attempt.state;
    attempt.command({ type: "submit", attempt: id, revision, value: "123456" });
  }
  await turn();
  await turn();
  assert.equal(attempt.state.phase, "done");
}

test("a bank that asks for a code on three finished syncs in a row starts only when the owner starts it", async () => {
  let asks = true;
  let runs = 0;
  const attempt = new Attempt({
    bank: "bmo",
    run: async (flow) => {
      runs++;
      if (asks) await flow.code("Text message");
    },
    publish: () => {},
  });
  await finishedSync(attempt);
  await finishedSync(attempt);
  assert.equal(attempt.state.codeStreak, 2);
  assert.equal(attempt.state.manualStart, undefined);
  await finishedSync(attempt);
  assert.equal(attempt.state.codeStreak, 3);
  assert.equal(attempt.state.manualStart, true);
  assert.match(attempt.state.message, /code 3 times in a row/);

  attempt.start("schedule");
  await turn();
  assert.equal(runs, 3);

  // A sync that needs no code ends the streak and the bank goes back to its schedule.
  asks = false;
  await finishedSync(attempt);
  assert.equal(attempt.state.codeStreak, 0);
  assert.equal(attempt.state.manualStart, undefined);
  attempt.start("schedule");
  await turn();
  assert.equal(runs, 5);
});

test("a scheduled start never begins another sync while one waits for the owner", async () => {
  let runs = 0;
  const attempt = new Attempt({
    bank: "nbdb",
    run: async (flow) => {
      runs++;
      await flow.choose(["Email", "Text"]);
    },
    publish: () => {},
  });
  attempt.start("schedule");
  await turn();
  assert.equal(attempt.state.phase, "choose");
  const id = attempt.state.attempt;
  attempt.start("schedule");
  await turn();
  assert.equal(runs, 1);
  assert.equal(attempt.state.attempt, id);
  await attempt.close();
});

test("messages follow the style guide: fixed steps, named bank, code length in the prompt", async () => {
  const seen: Status[] = [];
  let release = () => {};
  const attempt = new Attempt({
    bank: "rogers-bank",
    run: async (flow) => {
      flow.progress("signingIn");
      // @ts-expect-error progress() takes a step key, never free text.
      if (false) flow.progress("Signing in to Rogers Bank.");
      await flow.choose(["Email", "Text message"]);
      await flow.code("Text message", undefined, 8);
      await new Promise<void>((resolve) => (release = resolve));
    },
    publish: (status) => seen.push(status),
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
  assert.equal(attempt.state.message, "Choose where Rogers Bank sends your code.");
  answer("Text message");
  await turn();
  const code = attempt.state;
  assert.equal(code.phase, "code");
  assert.equal(code.phase === "code" && code.digits, 8);
  assert.equal(code.message, "Enter the 8-digit code Rogers Bank sent to your phone.");
  answer("12345678");
  assert.equal(attempt.state.message, "Checking your code");
  assert.ok(seen.some((s) => s.message === "Signing in"));
  assert.ok(seen.every((s) => !s.message.includes("{bank}")));
  await turn();
  release();
  await turn();
  assert.equal(attempt.state.message, outcomes.imported);
});

test("failed scheduled syncs count up, owner-started ones don't, and a finished sync resets the count", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  let fail = true;
  const attempt = new Attempt({
    bank: "nbdb",
    run: async () => {
      if (fail) throw new ConnectionError("unavailable", failures.bankError);
    },
    publish: () => {},
  });
  attempt.start("schedule");
  await turn();
  attempt.start("schedule");
  await turn();
  assert.equal(attempt.state.phase, "failed");
  assert.equal(attempt.state.failStreak, 2);

  attempt.start("owner");
  await turn();
  assert.equal(attempt.state.failStreak, 2);

  fail = false;
  attempt.start("schedule");
  await turn();
  assert.equal(attempt.state.phase, "done");
  assert.equal(attempt.state.failStreak, 0);
  assert.equal(attempt.state.lastSyncedAt, 1_700_000_000_000);
});
