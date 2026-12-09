// Unit tests for BrowserBank's page guards (refusals, failed requests, leaving the bank's site),
// NBDB's overrides of them, NBDB's Okta error tables and code length, and expectControl.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Locator, Page, Request, Response } from "playwright-core";
import { BrowserBank, hideFieldValues } from "../../src/banks/BrowserBank.ts";
import { ConnectionError } from "../../src/banks/connection-errors.ts";
import { failures } from "../../src/shared/messages.ts";
import { codeLengthOf, NBDB } from "../../src/banks/nbdb/NBDB.ts";
import type { SyncResult } from "../../src/shared/sync-result.ts";
import { silentFlow } from "../helpers/banks.ts";

// A Page stand-in that only emits the events the guards listen to.
class FakePage extends EventEmitter {
  private readonly frame = { url: () => this.address };
  address = "https://bank.test/";
  mainFrame() {
    return this.frame;
  }
  navigate(address: string) {
    this.address = address;
    this.emit("framenavigated", this.frame);
  }
  // Emits the request, then its response with `status`.
  answer(url: string, method: string, status: number) {
    const request = fakeRequest(url, method);
    this.emit("request", request);
    this.emit("response", {
      url: () => url,
      status: () => status,
      headers: () => ({}),
      request: () => request,
      frame: () => undefined,
    } as unknown as Response);
  }
  // Emits the request, then its failure with no response.
  fail(url: string, method: string) {
    const request = fakeRequest(url, method);
    this.emit("request", request);
    this.emit("requestfailed", request);
  }
}

function fakeRequest(url: string, method: string) {
  return {
    url: () => url,
    method: () => method,
    isNavigationRequest: () => false,
    resourceType: () => "fetch",
    failure: () => ({ errorText: "net::ERR_CONNECTION_RESET" }),
  } as unknown as Request;
}

// Starts the guards that sync() starts, and reports how they stopped the sync.
function guard(bank: BrowserBank, page: FakePage) {
  const inside = bank as unknown as {
    page: Page;
    watchPage(): () => void;
    signal: AbortSignal;
  };
  inside.page = page as unknown as Page;
  inside.watchPage();
  return () => {
    const reason: unknown = inside.signal.reason;
    if (!inside.signal.aborted) return "running";
    return reason instanceof ConnectionError ? reason.reason : "other";
  };
}

class TestBank extends BrowserBank {
  protected readonly bank = "rogers-bank";
  protected readonly home = "https://bank.test/";
  ownReplies = false;
  watchFailures = false;
  protected isTrusted(url: URL) {
    return url.origin === "https://bank.test";
  }
  protected endpointOf() {
    return "sign-in" as const;
  }
  protected override classifiesOwnReply() {
    return this.ownReplies;
  }
  protected override failsOnRequestFailure() {
    return this.watchFailures;
  }
  protected login(): Promise<Response> {
    throw new Error("Not used in this test");
  }
  protected readAccounts(): Promise<SyncResult> {
    throw new Error("Not used in this test");
  }
}

const signIn = "https://api.bnc.ca/bnc/prod-okta/sso/api/v1/authn";
const verify = signIn + "/factors/abc/verify";
const wealth = "https://iiroc.investments.apis.bnc.ca/orion-api/v1/1";

test("a 403 stops the sync as blocked unless the bank reads that endpoint's replies itself", () => {
  const page = new FakePage();
  const status = guard(new TestBank(silentFlow(), []), page);
  page.answer("https://bank.test/login", "POST", 403);
  assert.equal(status(), "blocked");

  const own = new TestBank(silentFlow(), []);
  own.ownReplies = true;
  const ownPage = new FakePage();
  const ownStatus = guard(own, ownPage);
  ownPage.answer("https://bank.test/login", "POST", 403);
  assert.equal(ownStatus(), "running");
  // Being asked to wait still stops the sync.
  ownPage.answer("https://bank.test/login", "POST", 429);
  assert.equal(ownStatus(), "throttled");
});

test("leaving for a browser error page is unavailable; another site is blocked", () => {
  const offline = new FakePage();
  const offlineStatus = guard(new TestBank(silentFlow(), []), offline);
  offline.navigate("chrome-error://chromewebdata/");
  assert.equal(offlineStatus(), "unavailable");

  const elsewhere = new FakePage();
  const elsewhereStatus = guard(new TestBank(silentFlow(), []), elsewhere);
  elsewhere.navigate("https://other.test/login");
  assert.equal(elsewhereStatus(), "blocked");
});

test("a failed request stops the sync as unavailable only when the bank watches it", () => {
  const quiet = new FakePage();
  const quietStatus = guard(new TestBank(silentFlow(), []), quiet);
  quiet.fail("https://bank.test/login", "POST");
  assert.equal(quietStatus(), "running");

  const watching = new TestBank(silentFlow(), []);
  watching.watchFailures = true;
  const page = new FakePage();
  const status = guard(watching, page);
  page.fail("https://bank.test/login", "POST");
  assert.equal(status(), "unavailable");
});

test("NBDB reads its own sign-in and verification refusals", () => {
  const page = new FakePage();
  page.address = "https://client.bnc.ca/nbdb/home";
  const status = guard(new NBDB(silentFlow(), []), page);
  page.answer(signIn, "POST", 403);
  page.answer(verify, "POST", 403);
  assert.equal(status(), "running");
  page.answer(wealth + "/users/session", "POST", 403);
  assert.equal(status(), "blocked");
});

test("NBDB leaving its sites is unavailable", () => {
  const page = new FakePage();
  const status = guard(new NBDB(silentFlow(), []), page);
  page.navigate("https://other.test/");
  assert.equal(status(), "unavailable");
});

test("NBDB fails on a lost sign-in request but not on its own canceled summary", () => {
  const page = new FakePage();
  const status = guard(new NBDB(silentFlow(), []), page);
  page.fail(wealth + "/portfolios/summary", "GET");
  assert.equal(status(), "running");
  page.fail(signIn, "POST");
  assert.equal(status(), "unavailable");
});

class OktaCodes extends NBDB {
  reason(code: string, step: "sign-in" | "verification") {
    try {
      this.checkAuth(
        code,
        step === "sign-in" ? this.signInErrors : this.verificationErrors,
      );
    } catch (error) {
      if (error instanceof ConnectionError) return error.reason;
      throw error;
    }
    return "not listed";
  }
}

test("NBDB looks up sign-in and verification codes in separate tables", () => {
  const codes = new OktaCodes(silentFlow(), []);
  assert.equal(codes.reason("E0000004", "sign-in"), "credentials");
  assert.equal(codes.reason("E0000004", "verification"), "not listed");
  assert.equal(codes.reason("E0000068", "verification"), "unavailable");
  assert.equal(codes.reason("E0000068", "sign-in"), "not listed");
  // Codes are looked up as own keys only.
  assert.equal(codes.reason("constructor", "sign-in"), "not listed");
  assert.equal(codes.reason("toString", "verification"), "not listed");
});

test("NBDB's code length is a whole number from 1 to 16", () => {
  assert.equal(codeLengthOf("6"), 6);
  assert.equal(codeLengthOf("16"), 16);
  for (const value of [null, "", "0", "17", "6abc", "6.5", "-6"]) {
    assert.equal(codeLengthOf(value), undefined, String(value));
  }
});

// --- expectControl ---

// A Locator stand-in with the state expectControl reads.
function fakeControl({
  count = 1,
  visible = true,
  enabled = true,
  ariaDisabled = null as string | null,
  editable = true,
} = {}) {
  return {
    count: async () => count,
    isVisible: async () => visible,
    isEnabled: async () => enabled,
    getAttribute: async (name: string) =>
      name === "aria-disabled" ? ariaDisabled : null,
    isEditable: async () => editable,
  } as unknown as Locator;
}

class ControlBank extends TestBank {
  expect(control: Locator, editable = false) {
    return this.expectControl(control, "sign-in form", { editable });
  }
}

test("expectControl returns one usable control", async () => {
  const bank = new ControlBank(silentFlow(), []);
  const control = fakeControl();
  assert.equal(await bank.expect(control), control);
  assert.equal(await bank.expect(control, true), control);
  // A button need not be editable.
  assert.ok(await bank.expect(fakeControl({ editable: false })));
});

test("expectControl fails as blocked when the control changed", async () => {
  const bank = new ControlBank(silentFlow(), []);
  const changed = [
    fakeControl({ count: 0 }),
    fakeControl({ count: 2 }),
    fakeControl({ visible: false }),
    fakeControl({ enabled: false }),
    fakeControl({ ariaDisabled: "true" }),
  ];
  for (const control of changed) {
    await assert.rejects(
      bank.expect(control),
      (error: unknown) =>
        error instanceof ConnectionError &&
        error.reason === "blocked" &&
        error.message === failures.pageChanged &&
        error.detail === "changed: sign-in form",
    );
  }
  await assert.rejects(
    bank.expect(fakeControl({ editable: false }), true),
    (error: unknown) => error instanceof ConnectionError && error.reason === "blocked",
  );
});

test("a bank's own refusal is logged with its stage, and the failed request is named without its address", (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => logged.push(line));
  const bank = new TestBank(silentFlow(), []);
  bank.watchFailures = true;
  const page = new FakePage();
  guard(bank, page);
  page.fail("https://bank.test/secret-path", "POST");
  const inside = bank as unknown as { failure(error: unknown): unknown };
  const failure = inside.failure(new ConnectionError("blocked", "No."));
  assert.ok(failure instanceof ConnectionError);
  const line = JSON.parse(logged.at(-1)!);
  assert.equal(line.event, "bank_reader_step_failed");
  assert.equal(line.stage, "entry");
  assert.equal(line.reason, "unavailable");
  assert.deepEqual(line.failedRequest, {
    type: "fetch",
    method: "POST",
    error: "net::ERR_CONNECTION_RESET",
  });
  assert.ok(!logged.at(-1)!.includes("secret-path"));
});

test("the failure capture's accessibility tree leaves out typed field values", () => {
  const tree = [
    '- heading "Log In" [level=1]',
    '- textbox "User ID": someone',
    '  - textbox "Password": hunter2: with colon',
    '- searchbox "Search"',
    '- combobox "Timeframe Last 30 Days": Last 30 Days',
    "- text: Remember Me",
  ].join("\n");
  assert.equal(
    hideFieldValues(tree),
    [
      '- heading "Log In" [level=1]',
      '- textbox "User ID"',
      '  - textbox "Password"',
      '- searchbox "Search"',
      '- combobox "Timeframe Last 30 Days"',
      "- text: Remember Me",
    ].join("\n"),
  );
});
