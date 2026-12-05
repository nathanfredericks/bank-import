import { setTimeout as delay } from "node:timers/promises";
import type { Frame, Locator, Page, Request, Response } from "playwright";
import { ConnectionError, throttled } from "../connection-errors.ts";
import type { ReaderFlow } from "../../sync/attempt.ts";
import { usable, visible } from "../locators.ts";
import { askCode, credentials, sessionRestoreWait } from "../reader-page.ts";
import { readAccounts } from "./NBDB.ts";
import { oktaResult } from "./schemas.ts";
import {
  codeControls,
  codeLength,
  credentialControls,
  methodControls,
  passwordField,
  postMessageOverlay,
} from "./ui.ts";

const loginOrigin = "https://client.bnc.ca";
const home = loginOrigin + "/nbdb/home";
const auth = "https://api.bnc.ca/bnc/prod-okta/sso/api/v1/authn";
const wealth = "https://iiroc.investments.apis.bnc.ca/orion-api/v1/1";
const stepDeadline = 90_000;

type Endpoint =
  | "sign-in"
  | "verification"
  | "wealth session"
  | "portfolio summary";
// restore: waiting for the saved session; rejected: the bank refused it; credentials: sign-in
// submitted; verifying: verification code submitted.
type Phase = "restore" | "rejected" | "credentials" | "verifying";

const failureMessages: Record<Endpoint, string> = {
  "sign-in": "NBDB couldn’t complete sign-in.",
  verification: "NBDB couldn’t confirm your verification code.",
  "wealth session": "NBDB couldn’t open your portfolio.",
  "portfolio summary": "NBDB couldn’t load your portfolio balances.",
};

function endpointOf(request: Request): Endpoint | undefined {
  const url = URL.parse(request.url());
  if (!url) return;
  const endpoint = url.origin + url.pathname;
  if (
    request.method() === "GET" &&
    endpoint === wealth + "/portfolios/summary"
  ) {
    return "portfolio summary";
  }
  if (request.method() !== "POST") return;
  if (endpoint === auth) return "sign-in";
  if (endpoint === wealth + "/users/session") return "wealth session";
  if (endpoint.startsWith(auth + "/factors/") && endpoint.endsWith("/verify")) {
    return "verification";
  }
}

async function oktaResultOf(response: Response, endpoint: Endpoint) {
  const result = oktaResult.safeParse(
    await response.json().catch(() => undefined),
  );
  if (!result.success) {
    throw new ConnectionError(
      "unavailable",
      `NBDB ${endpoint} returned an unexpected response (HTTP ${response.status()}).`,
    );
  }
  return result.data;
}

async function checkSignIn(response: Response) {
  const result = await oktaResultOf(response, "sign-in");
  if ("errorCode" in result) {
    if (result.errorCode === "E0000004") {
      throw new ConnectionError(
        "credentials",
        "NBDB did not accept the saved username or password.",
      );
    }
    throw new ConnectionError(
      "unavailable",
      `NBDB sign-in failed with ${result.errorCode}.`,
    );
  }
  if (result.status !== "MFA_REQUIRED" && result.status !== "SUCCESS") {
    throw new ConnectionError(
      "unavailable",
      `NBDB sign-in returned status ${result.status}.`,
    );
  }
}

async function checkVerification(response: Response): Promise<never> {
  const result = await oktaResultOf(response, "verification");
  if ("status" in result) {
    throw new ConnectionError(
      "unavailable",
      `NBDB verification returned status ${result.status}.`,
    );
  }
  // E0000068 is the bank's invalid-code response.
  const problem =
    result.errorCode === "E0000068" ? "rejected the code" : result.errorCode;
  throw new ConnectionError("unavailable", `NBDB verification failed: ${problem}.`);
}

async function watchFor(
  signal: AbortSignal,
  locator: Locator,
  error: ConnectionError,
): Promise<never> {
  await visible(locator).first().waitFor({ signal, timeout: 0 });
  throw error;
}

function refreshControl(page: Page) {
  return visible(page.locator('app-refresh a[aria-label="Refresh"]'));
}

// NBDB's wealth bearer lives in the client heap. Keeping the signed-in tab open leaves the
// bank's own renewal and expiry behavior authoritative.
export async function parkPage(page: Page, signal: AbortSignal) {
  if (
    URL.parse(page.url())?.origin !== loginOrigin ||
    page.context().pages().length !== 1
  ) {
    throw new Error("NBDB did not retain one trusted bank tab");
  }
  const refresh = refreshControl(page);
  if (!(await usable(refresh))) {
    throw new Error("NBDB did not retain one portfolio refresh control");
  }
  if (!(await postMessageOverlay(page)))
    await refresh.click({ trial: true, timeout: 15_000 });
  signal.throwIfAborted();
  if (page.isClosed()) throw new Error("NBDB bank tab closed");
}

type Snapshot = ReturnType<typeof readAccounts>;
type Action = { signal: AbortSignal; timeout: number };
// The one state the whole read shares: the page, the flow, and where the sign-in has got to.
type Read = {
  page: Page;
  flow: ReaderFlow;
  signal: AbortSignal;
  action: Action;
  summary: PromiseWithResolvers<Snapshot>;
  phase: Phase;
  method?: string;
  step: string;
  deadline: number;
};

function isBeforeSignIn(read: Read) {
  return read.phase === "restore" || read.phase === "rejected";
}

async function fillSignIn({ page, flow, action }: Read) {
  flow.progress("Signing in to NBDB");
  const { username, password } = credentials();
  const controls = await credentialControls(page, username);
  if (controls.username) {
    await controls.username.fill(username, action);
    if ((await controls.username.inputValue()) !== username) {
      throw new ConnectionError(
        "blocked",
        "NBDB could not retain the expected User ID.",
      );
    }
  }
  await controls.password.fill(password, action);
  return controls.submit;
}

async function chooseMethod({ page, flow, action }: Read) {
  const { options } = methodControls(page);
  const available: string[] = [];
  for (const [label, option] of options) {
    if (await usable(option)) available.push(label);
  }
  if (!available.length) {
    throw new ConnectionError(
      "blocked",
      "NBDB did not offer a supported verification method.",
    );
  }
  const method = await flow.choose(available);
  flow.signal.throwIfAborted();
  const option = options.get(method);
  if (!option)
    throw new ConnectionError(
      "unavailable",
      "NBDB has no verification method " + method,
    );
  await option.click(action);
  return method;
}

async function fillCode({ page, flow, action, method }: Read) {
  const code = await askCode(
    flow,
    method ?? "Bank verification",
    await codeLength(page),
  );
  const { field, submit } = codeControls(page);
  await field.fill(code, action);
  if ((await field.inputValue()) !== code) {
    throw new ConnectionError(
      "unavailable",
      "NBDB could not retain the complete verification code.",
    );
  }
  return submit;
}

async function resolveSummary(read: Read, ids: string[], response: Response) {
  try {
    read.summary.resolve(readAccounts(await response.json(), ids));
  } catch {
    throw new ConnectionError(
      "incomplete",
      "NBDB did not return all linked accounts and Canadian-dollar balances.",
    );
  }
}

async function inspect(read: Read, ids: string[], response: Response) {
  const request = response.request();
  const endpoint = endpointOf(request);
  const isDocument =
    request.isNavigationRequest() && request.frame() === read.page.mainFrame();
  if (!endpoint && !isDocument) return;
  const status = response.status();
  if (status === 429) throw throttled(response.headers()["retry-after"]);
  // A failed restore falls through to the sign-in form; it is only fatal once we have signed in.
  if (endpoint === "wealth session" && status === 401 && isBeforeSignIn(read)) {
    read.phase = "rejected";
    return;
  }
  if (endpoint === "sign-in" && !isBeforeSignIn(read))
    return checkSignIn(response);
  if (
    endpoint === "verification" &&
    status >= 400 &&
    read.phase === "verifying"
  ) {
    return checkVerification(response);
  }
  if (status === 403)
    throw new ConnectionError("blocked", "NBDB declined this request.");
  if (status === 401) {
    throw new ConnectionError(
      "expired",
      "NBDB no longer accepts this session or verification code.",
    );
  }
  if (status >= 400) {
    const message = endpoint
      ? failureMessages[endpoint]
      : "The NBDB page didn’t load.";
    throw new ConnectionError("unavailable", message);
  }
  if (endpoint === "portfolio summary")
    await resolveSummary(read, ids, response);
}

// Settles the summary promise with the first failure; returns the function that stops listening.
function listen(read: Read, ids: string[]) {
  const { page, summary, signal } = read;
  const onResponse = (response: Response) => {
    void inspect(read, ids, response).catch(summary.reject);
  };
  const onRequestFailed = (request: Request) => {
    const endpoint = endpointOf(request);
    // The bank cancels its first summary request while it establishes the session.
    if (endpoint && endpoint !== "portfolio summary") {
      summary.reject(new ConnectionError("unavailable", failureMessages[endpoint]));
    }
  };
  const onNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    if (
      url.protocol !== "https:" ||
      !/(^|\.)bnc\.ca$/.test(url.hostname) ||
      url.port
    ) {
      summary.reject(
        new ConnectionError(
          "unavailable",
          "NBDB left the expected sign-in or portfolio site.",
        ),
      );
    }
  };
  const onClose = () => {
    summary.reject(
      new ConnectionError("unavailable", "The NBDB browser page closed."),
    );
  };
  const onAbort = () => summary.reject(signal.reason);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  page.on("framenavigated", onNavigation);
  page.on("close", onClose);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    signal.removeEventListener("abort", onAbort);
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
    page.off("framenavigated", onNavigation);
    page.off("close", onClose);
  };
}

async function openPortfolio(read: Read) {
  const { page, signal, action } = read;
  const refresh = refreshControl(page);
  if (page.url() !== home || !(await refresh.count())) {
    await page.goto(home, { signal, timeout: 60_000, waitUntil: "load" });
    return;
  }
  read.step = "refreshing the retained portfolio";
  if (!(await usable(refresh))) {
    throw new ConnectionError(
      "unavailable",
      "NBDB did not show one usable portfolio refresh control.",
    );
  }
  // Dispatching the click refreshes without dismissing the covering message.
  if (await postMessageOverlay(page))
    await refresh.dispatchEvent("click", {}, action);
  else await refresh.click(action);
}

function checkDeadline(read: Read) {
  if (Date.now() < read.deadline) return;
  if (read.phase === "rejected") {
    throw new ConnectionError("expired", "NBDB could not restore this session.");
  }
  throw new ConnectionError("unavailable", `NBDB stopped while ${read.step}.`);
}

// Fills in whichever sign-in screen the bank is showing.
async function advanceSignIn(read: Read, started: number) {
  const { page, flow, action } = read;
  const choosingMethod = (await methodControls(page).root.count()) > 0;
  const enteringCode = (await codeControls(page).field.count()) > 0;
  const restored = Date.now() - started >= sessionRestoreWait;
  if (
    isBeforeSignIn(read) &&
    !choosingMethod &&
    !enteringCode &&
    restored &&
    (await passwordField(page).count())
  ) {
    read.step = "signing in";
    const submit = await fillSignIn(read);
    read.phase = "credentials";
    await submit.click(action);
    flow.progress("Waiting for NBDB to confirm sign-in");
  }
  if (!read.method && choosingMethod) {
    read.step = "choosing the verification method";
    read.method = await chooseMethod(read);
    read.deadline = Date.now() + stepDeadline;
  }
  if (enteringCode && read.phase !== "verifying") {
    read.step = "entering the verification code";
    const submit = await fillCode(read);
    read.deadline = Date.now() + stepDeadline;
    read.phase = "verifying";
    await submit.click(action);
    flow.progress("Waiting for your NBDB portfolio");
  }
}

async function drive(read: Read): Promise<never> {
  await openPortfolio(read);
  const started = Date.now();
  for (;;) {
    read.signal.throwIfAborted();
    checkDeadline(read);
    if (new URL(read.page.url()).origin === loginOrigin)
      await advanceSignIn(read, started);
    await delay(200, undefined, { signal: read.signal });
  }
}

// Playwright runs the handler whenever the dialog covers an action it is retrying.
async function declineTracking(read: Read, dialog: Locator) {
  const previous = read.step;
  read.step = "declining optional tracking";
  try {
    await dialog
      .getByRole("button", { name: "Refuse all", exact: true })
      .click(read.action);
    await dialog.waitFor({ ...read.action, state: "hidden" });
    read.step = previous;
  } catch (error) {
    read.summary.reject(error);
  }
}

function stepFailure(error: unknown, step: string) {
  if (error instanceof ConnectionError) return error;
  console.error(
    JSON.stringify({
      event: "bank_reader_step_failed",
      bank: "nbdb",
      step,
      errorKind: error instanceof Error ? error.name : "UnknownError",
    }),
  );
  return new ConnectionError("unavailable", `NBDB stopped while ${step}.`);
}

export async function readLive(page: Page, ids: string[], flow: ReaderFlow) {
  flow.signal.throwIfAborted();
  const stop = new AbortController();
  const signal = AbortSignal.any([flow.signal, stop.signal]);
  const read: Read = {
    page,
    flow,
    signal,
    action: { signal, timeout: 15_000 },
    summary: Promise.withResolvers<Snapshot>(),
    phase: "restore",
    step: "opening the sign-in page",
    deadline: Date.now() + stepDeadline,
  };
  const stopListening = listen(read, ids);
  const privacyDialog = page.getByRole("dialog").filter({
    has: page.getByRole("heading", {
      name: "Respecting your privacy",
      exact: true,
    }),
    visible: true,
  });
  try {
    await page.addLocatorHandler(privacyDialog, (dialog) =>
      declineTracking(read, dialog),
    );
    flow.progress("Opening the NBDB portfolio");
    const result = await Promise.race([
      read.summary.promise,
      watchFor(
        signal,
        page.locator("app-validation-code-expiry-dialog"),
        new ConnectionError("expired", "NBDB says the verification code expired."),
      ),
      watchFor(
        signal,
        page.locator("app-account-locked, app-temp-iam-password-component"),
        new ConnectionError(
          "blocked",
          "NBDB requires owner action before sign-in can continue.",
        ),
      ),
      drive(read),
    ]);
    flow.signal.throwIfAborted();
    flow.connected();
    return result;
  } catch (error) {
    flow.signal.throwIfAborted();
    stop.abort();
    throw stepFailure(error, read.step);
  } finally {
    stopListening();
    stop.abort();
    await page.removeLocatorHandler(privacyDialog).catch(() => {});
  }
}
