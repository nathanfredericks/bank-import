// Unit tests for the bank base classes: matchAccounts, waitForScreen and lossless JSON.
import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page, Response } from "playwright-core";
import { accountId, matchAccounts } from "../../src/banks/Bank.ts";
import { BrowserBank } from "../../src/banks/BrowserBank.ts";
import { ConnectionError } from "../../src/banks/connection-errors.ts";
import { parseLosslessJson } from "../../src/banks/money.ts";
import type { BankFlow } from "../../src/sync/attempt.ts";
import type { SyncResult } from "../../src/shared/sync-result.ts";

function isIncomplete(error: unknown) {
  return error instanceof ConnectionError && error.reason === "incomplete";
}

// --- matchAccounts ---

const first = accountId("1001");
const second = accountId("1002");
const unrelated = accountId("9999");

test("exact: returns each expected account with its id, in expected order", () => {
  const found = [{ number: "1002" }, { number: "1001" }];
  const matched = matchAccounts(found, (a) => a.number, [first, second]);
  assert.deepEqual(matched, [
    { id: first, account: { number: "1001" } },
    { id: second, account: { number: "1002" } },
  ]);
});

test("exact: an account the owner did not link is incomplete", () => {
  assert.throws(
    () => matchAccounts(["1001", "1002", "9999"], (n) => n, [first, second]),
    isIncomplete,
  );
});

test("exact and subset: a missing expected account is incomplete", () => {
  for (const mode of ["exact", "subset"] as const) {
    assert.throws(
      () => matchAccounts(["1001"], (n) => n, [first, second], mode),
      isIncomplete,
    );
  }
});

test("exact and subset: an expected account listed twice is incomplete", () => {
  assert.throws(
    () => matchAccounts(["1001", "1001"], (n) => n, [first, second]),
    isIncomplete,
  );
  assert.throws(
    () => matchAccounts(["1001", "1001", "1002"], (n) => n, [first, second], "subset"),
    isIncomplete,
  );
});

test("subset: other accounts at the bank are ignored", () => {
  const matched = matchAccounts(
    ["9999", "1002", "9999", "1001"],
    (n) => n,
    [first, second],
    "subset",
  );
  assert.deepEqual(
    matched.map(({ id }) => id),
    [first, second],
  );
  assert.ok(!matched.some(({ id }) => id === unrelated));
});

// --- waitForScreen ---

// A Locator stand-in: waitFor() resolves once show() is called, or rejects on abort.
class FakeLocator {
  private shown = Promise.withResolvers<void>();
  aborted = false;
  show() {
    this.shown.resolve();
  }
  first() {
    return this;
  }
  waitFor({ signal }: { signal: AbortSignal }) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener(
        "abort",
        () => {
          this.aborted = true;
          reject(signal.reason);
        },
        { once: true },
      );
      void this.shown.promise.then(resolve);
    });
  }
}

// A Page stand-in whose waitForResponse() resolves with what arrive() is given.
class FakePage {
  private next = Promise.withResolvers<Response>();
  arrive(response: Response) {
    this.next.resolve(response);
  }
  waitForResponse(_match: unknown, { signal }: { signal: AbortSignal }) {
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      void this.next.promise.then(resolve);
    });
  }
}

function silentFlow(): BankFlow {
  return {
    signal: new AbortController().signal,
    progress() {},
    choose: () => Promise.reject(new Error("No MFA in this test")),
    code: () => Promise.reject(new Error("No MFA in this test")),
    connected() {},
  };
}

class ScreenTestBank extends BrowserBank {
  protected readonly bank = "rogers-bank";
  protected readonly home = "https://bank.test/";
  constructor(page: FakePage) {
    super(silentFlow(), []);
    this.page = page as unknown as Page;
  }
  protected isTrusted() {
    return true;
  }
  protected endpointOf() {
    return "account-summary" as const;
  }
  protected login(): Promise<Response> {
    throw new Error("Not used in this test");
  }
  protected readAccounts(): Promise<SyncResult> {
    throw new Error("Not used in this test");
  }
  screen(
    screens: Record<string, FakeLocator>,
    options: { summary?: () => boolean; restoreWait?: number; timeout?: number },
  ) {
    return this.waitForScreen(
      screens as unknown as Record<string, Locator>,
      options,
    );
  }
}

const summary = () => true;
const summaryResponse = { url: () => "https://bank.test/summary" } as Response;

test("waitForScreen returns the first screen that becomes visible", async () => {
  const page = new FakePage();
  const login = new FakeLocator();
  const code = new FakeLocator();
  const waiting = new ScreenTestBank(page).screen(
    { login, code },
    { summary, restoreWait: 50 },
  );
  code.show();
  assert.equal(await waiting, "code");
  // The other waits are stopped once one screen wins.
  assert.ok(login.aborted);
});

test("waitForScreen returns the summary response when it comes first", async () => {
  const page = new FakePage();
  const waiting = new ScreenTestBank(page).screen(
    { login: new FakeLocator() },
    { summary },
  );
  page.arrive(summaryResponse);
  assert.equal(await waiting, summaryResponse);
});

test("waitForScreen lets a restoring session's summary beat the login screen", async () => {
  const page = new FakePage();
  const login = new FakeLocator();
  const waiting = new ScreenTestBank(page).screen(
    { login },
    { summary, restoreWait: 200 },
  );
  login.show();
  setTimeout(() => page.arrive(summaryResponse), 20);
  assert.equal(await waiting, summaryResponse);
});

test("waitForScreen returns login once it has stayed up for restoreWait", async () => {
  const page = new FakePage();
  const login = new FakeLocator();
  const waiting = new ScreenTestBank(page).screen(
    { login },
    { summary, restoreWait: 20 },
  );
  login.show();
  assert.equal(await waiting, "login");
});

test("waitForScreen gives up after its timeout", async () => {
  const page = new FakePage();
  await assert.rejects(
    new ScreenTestBank(page).screen(
      { login: new FakeLocator() },
      { summary, timeout: 30 },
    ),
    (error: unknown) => error instanceof Error && error.name === "TimeoutError",
  );
});

// --- parseLosslessJson ---

// The three revivers it replaces, copied from the baseline.
type Context = { source?: string };
function rogersReviver(key: string, value: unknown, context?: Context) {
  return key === "value" && typeof value === "number" ? context?.source : value;
}
function bmoReviver(key: string, value: unknown, context?: Context) {
  return key === "amount" && typeof value === "number" ? context?.source : value;
}
function tangerineReviver(key: string, value: unknown, context?: Context) {
  if (
    typeof value !== "number" ||
    !["amount", "originalAmount", "id"].includes(key)
  ) {
    return value;
  }
  if (context?.source === undefined) throw new Error("no source");
  return context.source;
}

const sample = JSON.stringify({
  rows: [
    { amount: 0, value: 0, id: 1, originalAmount: 0, total: 0 },
    { amount: "12.30", value: "-5.00", id: "abc" },
  ],
})
  // JSON.stringify drops trailing zeros, so write the numbers as a bank would send them.
  .replace('"amount":0', '"amount":12.30')
  .replace('"value":0', '"value":1.005')
  .replace('"id":1', '"id":12345678901234567890')
  .replace('"originalAmount":0', '"originalAmount":-0.10')
  .replace('"total":0', '"total":7.50');

test("parseLosslessJson matches each old reviver for its keys", () => {
  for (const [keys, reviver] of [
    [["value"], rogersReviver],
    [["amount"], bmoReviver],
    [["amount", "originalAmount", "id"], tangerineReviver],
  ] as const) {
    assert.deepEqual(
      parseLosslessJson(sample, keys),
      JSON.parse(sample, reviver),
    );
  }
});

test("parseLosslessJson keeps decimals as written and leaves other keys alone", () => {
  const parsed = parseLosslessJson(sample, [
    "amount",
    "value",
    "id",
    "originalAmount",
  ]) as { rows: Record<string, unknown>[] };
  assert.deepEqual(parsed.rows[0], {
    amount: "12.30",
    value: "1.005",
    id: "12345678901234567890",
    originalAmount: "-0.10",
    total: 7.5,
  });
  assert.deepEqual(parsed.rows[1], {
    amount: "12.30",
    value: "-5.00",
    id: "abc",
  });
});

test("parseLosslessJson is incomplete when Node gives no number source", (t) => {
  const parse = JSON.parse;
  t.mock.method(
    JSON,
    "parse",
    (text: string, reviver?: (key: string, value: unknown) => unknown) =>
      parse(text, reviver && ((key, value) => reviver(key, value))),
  );
  assert.throws(() => parseLosslessJson('{"value":1.5}', ["value"]), isIncomplete);
  // Values under other keys never need the source.
  assert.deepEqual(parseLosslessJson('{"other":1.5}', ["value"]), {
    other: 1.5,
  });
});
