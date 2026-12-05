import { setTimeout as delay } from "node:timers/promises";
import type { Locator, Page, Request, Response } from "playwright";
import { z } from "zod";
import {
  ConnectionError,
  checkStatus,
  incomplete,
  ownerActionRequired,
  unexpectedPage,
} from "../connection-errors.ts";
import type { ReaderFlow } from "../../sync/attempt.ts";
import { CaptchaRun, captchaBlocked } from "../../captcha/index.ts";
import type { PostedSnapshot } from "../../ynab/plan.ts";
import {
  dateSetting,
  postedWindow,
  type PostedWindow,
} from "../../shared/dates.ts";
import { requireUsable, visible } from "../locators.ts";
import {
  askCode,
  credentials,
  decode,
  onBankPage,
  sessionRestoreWait,
  type ReaderPage,
} from "../reader-page.ts";
import {
  initialState,
  readCard,
  validateCards,
  type AmexCard,
  type AmexPage,
} from "./Amex.ts";
import { activityPage } from "./schemas.ts";

const web = "https://www.americanexpress.com";
const global = "https://global.americanexpress.com";
const home = global + "/dashboard";
const loginEndpoint = global + "/myca/logon/canlac/action/login";
const isLoginEndpoint = (url: URL) => url.href === loginEndpoint;
const activityEndpoint =
  "https://functions.americanexpress.com/ReadAccountActivity.web.v1";
const stateTimeout = 30_000;
const startDate = dateSetting("AMEX_START_DATE");

type State =
  | "summary"
  | "login"
  | "methods"
  | "code"
  | "trust"
  | "canadian-entry";

function ownerAction(): never {
  return ownerActionRequired("amex");
}
const only = (control: Locator, editable = false) =>
  requireUsable(control, ownerAction, editable);
const moduleForm = (page: Page, name: string) =>
  visible(page.locator(`[data-module-name="${name}"] form`));
const loginForm = (page: Page) => visible(page.locator("#LoginComponent form"));
const question = (page: Page) =>
  moduleForm(page, "identity-components-question");
const codeField = (page: Page) =>
  question(page)
    .locator('#question-input[autocomplete="one-time-code"]')
    .and(question(page).getByLabel("Verification Code", { exact: true }))
    .filter({ visible: true });

function trusted(url: URL) {
  return [web, global].includes(url.origin) && !url.username && !url.password;
}
function isLogin(response: Response) {
  return (
    response.url() === loginEndpoint && response.request().method() === "POST"
  );
}
function isSummary(response: Response) {
  const url = new URL(response.url());
  return (
    response.request().isNavigationRequest() &&
    url.origin === global &&
    ["/dashboard", "/activity"].includes(url.pathname)
  );
}
function isActivity(response: Response) {
  return (
    response.url() === activityEndpoint &&
    response.request().method() === "POST"
  );
}
// The login request after the verification code carries mfaId; only the first one is ours.
function isCredentialSubmission(request: Request) {
  const body = new URLSearchParams(request.postData() ?? "");
  return body.get("request_type") === "login" && !body.has("mfaId");
}

const loginResult = z.union([
  z.object({ statusCode: z.literal(0) }),
  z.object({ errorCode: z.string() }),
]);

async function checkLogin(response: Response) {
  if ([403, 429].includes(response.status())) {
    checkStatus(response.status(), response.headers()["retry-after"]);
  }
  const body: unknown = await response.json();
  const result = loginResult.safeParse(body);
  if (!result.success) {
    const keys =
      typeof body === "object" && body
        ? Object.keys(body).join(",")
        : typeof body;
    const status = response.status();
    throw new ConnectionError(
      "unavailable",
      "American Express sign-in returned an unrecognised response " +
        `(status ${status}, keys ${keys}).`,
    );
  }
  if ("statusCode" in result.data) return;
  const { errorCode } = result.data;
  if (/captcha/i.test(errorCode)) {
    throw new ConnectionError(
      "blocked",
      "American Express requires a CAPTCHA that could not be completed.",
    );
  }
  // LGON013 asks for the verification code that follows.
  if (errorCode === "LGON013") return;
  if (errorCode === "LGON001") {
    throw new ConnectionError(
      "credentials",
      "American Express declined the current User ID or password.",
    );
  }
  if (errorCode === "LGON005") ownerAction();
  throw new ConnectionError(
    "unavailable",
    `American Express sign-in failed with ${errorCode}.`,
  );
}

async function signIn(
  page: Page,
  session: ReaderPage,
  captcha: CaptchaRun,
) {
  const { signal } = session;
  session.stage("username");
  if (await page.getByRole("dialog").filter({ visible: true }).count())
    ownerAction();
  const form = await only(loginForm(page));
  const field = (selector: string) =>
    only(form.locator(selector).filter({ visible: true }), true);
  const user = await field("#eliloUserID");
  const password = await field('#eliloPassword[type="password"]');
  const submit = await only(
    form.locator('#loginSubmit[type="submit"]').filter({ visible: true }),
  );
  const saved = credentials();
  await user.fill(saved.username, { signal });
  session.stage("password");
  await password.fill(saved.password, { signal });
  // The login endpoint is the only request this page may rewrite.
  await captcha.solveAndAttach(isLoginEndpoint).catch(captchaBlocked);
  session.stage("submit");
  await submit.click({ signal });
}

// Amex says the code is only sent to the channel chosen here, so the owner picks it.
async function requestCode(page: Page, session: ReaderPage, flow: ReaderFlow) {
  const { signal } = session;
  session.stage("methods");
  const form = await only(moduleForm(page, "identity-components-otp"));
  let email: Locator | undefined;
  for (const radio of await form
    .locator('input[type="radio"]')
    .filter({ visible: true })
    .all()) {
    if (!(await radio.isEnabled())) continue;
    const option = z
      .object({ deliveryMethod: z.string() })
      .parse(JSON.parse(String(await radio.getAttribute("value"))));
    if (option.deliveryMethod === "EMAIL") email = radio;
  }
  if (!email) ownerAction();
  await flow.choose(["Email"]);
  signal.throwIfAborted();
  await email.check({ signal });
  session.stage("delivery");
  await (
    await only(form.getByRole("button", { name: "Continue", exact: true }))
  ).click({ signal });
}

async function enterCode(page: Page, session: ReaderPage, flow: ReaderFlow) {
  const { signal } = session;
  session.stage("code");
  const field = await only(codeField(page), true);
  await field.fill(await askCode(flow, "Email", 6), { signal });
  session.stage("verification");
  const next = question(page).getByRole("button", {
    name: "Continue",
    exact: true,
  });
  await (await only(next)).click({ signal });
}

// Continuing with "trust this device" unchecked goes straight back to sign-in, without enrolling.
async function declineTrust(page: Page, session: ReaderPage) {
  const form = await only(moduleForm(page, "trust"));
  const heading = form.getByRole("heading", {
    name: "Security Verification: Trust Device",
    exact: true,
  });
  await only(heading);
  const trust = form
    .locator('#trustDevice[type="checkbox"]')
    .filter({ visible: true });
  const checkbox = await only(trust);
  await only(form.locator("#device-name-input").filter({ visible: true }));
  if (await checkbox.isChecked()) ownerAction();
  const next = form.getByRole("button", { name: "Continue", exact: true });
  await (await only(next)).click({ signal: session.signal });
}

async function readActivity(
  page: Page,
  session: ReaderPage,
  card: AmexCard,
  window: PostedWindow,
) {
  const pages: AmexPage[] = [];
  let count = 0;
  let total = 0;
  do {
    const route = new URL("/activity", global);
    route.search = new URLSearchParams({
      account_key: card.account_key,
      startDate: window.start,
      endDate: window.end,
      status: "posted",
      ...(pages.length ? { page: String(pages.length + 1) } : {}),
    }).toString();
    const [response] = await Promise.all([
      session.next(isActivity, session.mark(), session.signal),
      page.goto(route.href, {
        waitUntil: "domcontentloaded",
        signal: session.signal,
      }),
    ]);
    checkStatus(response.status(), response.headers()["retry-after"]);
    const text = await response.text();
    const latest = decode(() => activityPage.parse(JSON.parse(text)));
    const latestCount = latest.activityData.data.reduce(
      (sum, group) => sum + group.transactions.length,
      0,
    );
    if (!pages.length) total = latest.activityData.totalTransactionCount;
    if (!latestCount && count < total) incomplete();
    pages.push(latest);
    count += latestCount;
  } while (count < total);
  return decode(() => readCard(card, pages, window.start, window.end));
}

type Seen = {
  summary?: Response;
  summaryState?: Promise<unknown>;
  credentialsSubmitted: boolean;
};
type Read = {
  page: Page;
  session: ReaderPage;
  flow: ReaderFlow;
  seen: Seen;
  captcha: CaptchaRun;
};

// Records the account summary page and fails the read on a bad activity or sign-in response.
function trackResponses(page: Page, seen: Seen, stop: AbortController) {
  const onResponse = (response: Response) => {
    if (isSummary(response) && response.ok()) {
      seen.summary = response;
      seen.summaryState = undefined;
    }
    if (isActivity(response)) {
      try {
        checkStatus(response.status(), response.headers()["retry-after"]);
      } catch (error) {
        stop.abort(error);
      }
    }
    if (isLogin(response) && seen.credentialsSubmitted) {
      if (isCredentialSubmission(response.request())) {
        void checkLogin(response).catch((error: unknown) => stop.abort(error));
      }
    }
  };
  const onRequestFailed = (request: Request) => {
    if (request.url() === loginEndpoint && seen.credentialsSubmitted) {
      stop.abort(
        new ConnectionError(
          "unavailable",
          "The American Express sign-in request did not complete.",
        ),
      );
    }
  };
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  return () => {
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
  };
}

async function inspect({
  page,
  session,
  seen,
}: Read): Promise<State | undefined> {
  session.signal.throwIfAborted();
  const url = new URL(page.url());
  if (!trusted(url)) ownerAction();
  if (url.origin === web && url.pathname === "/en-us/account/login")
    return "canadian-entry";
  if (seen.summary && url.origin === global) {
    seen.summaryState ??= seen.summary.text().then(initialState);
    await seen.summaryState.catch(() => unexpectedPage("amex"));
    return new URL(page.url()).origin === global ? "summary" : undefined;
  }
  if (await moduleForm(page, "identity-components-otp").count())
    return "methods";
  if (await codeField(page).count()) return "code";
  if (await moduleForm(page, "trust").count()) return "trust";
  const onLoginPage =
    url.origin === web && url.pathname === "/en-ca/account/login";
  if (onLoginPage && (await loginForm(page).count())) return "login";
  if (await question(page).locator("input").count()) ownerAction();
  return undefined;
}

async function waitFor(read: Read, accept: State[], settle = 0) {
  const started = Date.now();
  while (Date.now() - started < stateTimeout) {
    const state = await inspect(read);
    const restoring = state === "login" && Date.now() - started < settle;
    if (state && accept.includes(state) && !restoring) return state;
    await delay(100, undefined, { signal: read.session.signal });
  }
  return unexpectedPage("amex");
}

function watchExpiry(page: Page, session: ReaderPage) {
  const notice =
    "For your safety, we logged you out automatically after 5 minutes of inactivity. " +
    "Please log in again.";
  session.watchLocator(
    page.getByText(notice, { exact: true }),
    new ConnectionError(
      "expired",
      "American Express ended this session after inactivity.",
    ),
  );
}

// Moves through whichever sign-in screens the bank shows until the account summary is open.
async function reachSummary(read: Read) {
  const { page, session, flow, seen, captcha } = read;
  let state = await waitFor(
    read,
    ["summary", "login", "methods", "code", "trust", "canadian-entry"],
    sessionRestoreWait,
  );
  if (state === "canadian-entry") {
    session.stage("navigation");
    await page.goto(web + "/en-ca/account/login", {
      waitUntil: "domcontentloaded",
      signal: session.signal,
      timeout: 45_000,
    });
    const accept: State[] = ["summary", "login", "methods", "code", "trust"];
    state = await waitFor(read, accept, sessionRestoreWait);
  }
  if (state !== "summary") watchExpiry(page, session);
  if (state === "login") {
    seen.credentialsSubmitted = true;
    await signIn(page, session, captcha);
    state = await waitFor(read, ["summary", "methods", "code", "trust"]);
  }
  if (state === "methods") {
    await requestCode(page, session, flow);
    state = await waitFor(read, ["code"]);
  }
  if (state === "code") {
    await enterCode(page, session, flow);
    state = await waitFor(read, ["summary", "trust"]);
  }
  if (state === "trust") {
    await declineTrust(page, session);
    state = await waitFor(read, ["summary"]);
  }
  if (state !== "summary") unexpectedPage("amex");
  watchExpiry(page, session);
}

async function readCards(
  read: Read,
  expectedIds: string[],
  window: PostedWindow,
) {
  const { page, session, flow, seen } = read;
  session.stage("accounts");
  const decoded = await seen.summaryState;
  const cards = decode(() => validateCards(decoded, expectedIds));
  session.signal.throwIfAborted();
  flow.connected();
  session.stage("history");
  const accounts = [];
  for (const card of cards)
    accounts.push(await readActivity(page, session, card, window));
  return { kind: "posted", accounts } satisfies PostedSnapshot;
}

export function readLive(page: Page, expectedIds: string[], flow: ReaderFlow) {
  const window = postedWindow("AMEX_START_DATE", startDate);
  const stop = new AbortController();
  const seen: Seen = { credentialsSubmitted: false };
  const stopTracking = trackResponses(page, seen, stop);
  return onBankPage({
    bank: "amex",
    page,
    flow,
    home,
    trusted,
    signal: stop.signal,
    record: (response) => {
      if (isSummary(response)) return "account-summary";
      if (isActivity(response)) return "activity";
      if (isLogin(response)) return "sign-in";
    },
    read: async (session) => {
      const captcha = new CaptchaRun(page, {
        bank: "amex",
        signal: session.signal,
        onProgress: flow.progress,
      });
      const read = { page, session, flow, seen, captcha };
      await reachSummary(read);
      return readCards(read, expectedIds, window);
    },
  }).finally(stopTracking);
}
