import { setTimeout as delay } from "node:timers/promises";
import type { Page, Response, Route } from "playwright";
import {
  ConnectionError,
  checkStatus,
  incomplete,
} from "../connection-errors.ts";
import type { ReaderFlow } from "../../sync/attempt.ts";
import { accountId } from "../Bank.ts";
import { halifaxWindow } from "../../shared/dates.ts";
import { visible } from "../locators.ts";
import {
  askCode,
  credentials,
  decode,
  firstOf,
  onBankPage,
  readGet,
  sessionRestoreWait,
  type ReaderPage,
} from "../reader-page.ts";
import { readAccounts } from "./RogersBank.ts";
import { authBody, parseBankJson } from "./schemas.ts";

const site = "https://selfserve.rogersbank.com";
const api = "https://selfserve.apis.rogersbank.com";

function post(response: Response, path: string) {
  return (
    response.request().method() === "POST" && response.url() === api + path
  );
}
const signedIn = (r: Response) => post(r, "/v1/authenticate/user/");
const codeSent = (r: Response) =>
  post(r, "/v1/authenticate/generatecodefordevice/");
const codeChecked = (r: Response) =>
  post(r, "/v1/authenticate/validatepasscode/");

const accountPath =
  /^\/corebank\/v1\/account\/(\d+)\/customer\/(\d+)\/(detail|transactions)$/;
// The signed-in page loads these two itself; either one proves the session is open.
function accountData(r: Response) {
  const url = new URL(r.url());
  return (
    r.request().method() === "GET" &&
    url.origin === api &&
    accountPath.test(url.pathname)
  );
}

const installed = new WeakSet<Page>();

// Rogers' mobile channel (201) skips reCAPTCHA, so present the web page as that channel.
async function mobileChannel(page: Page) {
  if (installed.has(page)) return;
  installed.add(page);
  await page.route(api + "/**", async (route: Route) => {
    const request = route.request();
    const headers = { ...request.headers() };
    if (headers.channel === "101") headers.channel = "201";
    let postData = request.postData() ?? undefined;
    if (postData && headers["content-type"]?.includes("application/json")) {
      const body = JSON.parse(postData);
      if (body.channel === "101") body.channel = "201";
      delete body.recaptchaToken;
      postData = JSON.stringify(body);
      delete headers["content-length"];
    }
    await route.fallback({ headers, postData });
  });
}

// HTTP 401 is also used for reCAPTCHA, so password rejection is never inferred from status alone.
async function checkAuthResponse(response: Response) {
  const http = response.status();
  if (http !== 200 && http !== 400 && http !== 401) {
    checkStatus(http, response.headers()["retry-after"]);
  }
  const { status, errorCode } = authBody.parse(await response.json());
  if (http === 200 && status === 200) return;
  if (
    errorCode === "ERR_401_RECAPTCHA_LOW_SCORE" ||
    errorCode === "ERR_401_RECAPTCHA_VAL_ERROR"
  ) {
    throw new ConnectionError(
      "blocked",
      "Rogers Bank declined the browser security check.",
    );
  }
  if (
    errorCode === "ERR_401_ACCOUNT_LOCKED" ||
    errorCode === "COORP_401_USER_ERROR"
  ) {
    throw new ConnectionError(
      "blocked",
      "Rogers Bank requires owner action to sign in.",
    );
  }
  throw new ConnectionError(
    "unavailable",
    `Rogers Bank did not confirm sign-in (HTTP ${http}, status ${status}).`,
  );
}

function loginForm(page: Page) {
  return visible(
    page
      .locator("form")
      .filter({ has: page.locator("#Username") })
      .filter({ has: page.locator("#Password") }),
  );
}
function methodForm(page: Page) {
  return visible(
    page.getByRole("dialog").locator('form[aria-labelledby="contact-methods"]'),
  );
}
function codeForm(page: Page) {
  return visible(
    page
      .getByRole("dialog")
      .locator("form")
      .filter({ has: page.locator("#verificationCode") }),
  );
}

async function signIn(page: Page, session: ReaderPage) {
  const form = loginForm(page);
  const { username, password } = credentials();
  session.stage("username");
  await form.locator("#Username").fill(username, { signal: session.signal });
  session.stage("password");
  await form.locator("#Password").fill(password, { signal: session.signal });
  session.stage("submit");
  const since = session.mark();
  await form
    .getByRole("button", { name: "Sign in", exact: true })
    .click({ signal: session.signal });
  session.stage("authentication");
  await checkAuthResponse(await session.next(signedIn, since));
  return since;
}

async function chooseMethod(page: Page, session: ReaderPage, flow: ReaderFlow) {
  session.stage("methods");
  const form = methodForm(page);
  const methods = new Map([
    ["Email", form.getByRole("radio", { name: /@/ })],
    ["Text message", form.getByRole("radio", { name: /^\+/ })],
  ]);
  const offered = [];
  for (const [name, radio] of methods) {
    if (await radio.count()) offered.push(name);
  }
  if (!offered.length) {
    throw new ConnectionError(
      "blocked",
      "Rogers Bank did not offer a supported verification method.",
    );
  }
  const choice = await flow.choose(offered);
  session.signal.throwIfAborted();
  const radio = methods.get(choice);
  if (!radio) {
    throw new ConnectionError(
      "blocked",
      `Rogers Bank has no verification method "${choice}".`,
    );
  }
  await radio.check({ signal: session.signal });
  session.stage("delivery");
  const since = session.mark();
  await form
    .getByRole("button", { name: "Send code", exact: true })
    .click({ signal: session.signal });
  await checkAuthResponse(await session.next(codeSent, since));
  return choice;
}

async function enterCode(
  page: Page,
  session: ReaderPage,
  flow: ReaderFlow,
  method: string,
) {
  session.stage("code");
  const form = codeForm(page);
  await form.waitFor({ signal: session.signal });
  const code = await askCode(flow, method, 8);
  await form
    .locator("#verificationCode")
    .fill(code, { signal: session.signal });
  session.stage("verification");
  const since = session.mark();
  await form
    .getByRole("button", { name: "Continue", exact: true })
    .click({ signal: session.signal });
  await checkAuthResponse(await session.next(codeChecked, since));
  return since;
}

// A restored page can show the sign-in form before its account requests finish.
function nextScreen(
  page: Page,
  session: ReaderPage,
  since: number,
  allowLogin: boolean,
) {
  return firstOf<Response | "methods" | "code" | "login">(session.signal, [
    (waiting) => session.next(accountData, since, waiting),
    (waiting) =>
      methodForm(page)
        .first()
        .waitFor({ signal: waiting })
        .then(() => "methods"),
    (waiting) =>
      codeForm(page)
        .first()
        .waitFor({ signal: waiting })
        .then(() => "code"),
    ...(allowLogin
      ? [
          (waiting: AbortSignal) =>
            delay(sessionRestoreWait, undefined, { signal: waiting })
              .then(() => loginForm(page).first().waitFor({ signal: waiting }))
              .then(() => "login" as const),
        ]
      : []),
  ]);
}

// Returns the first account data response, signing in and verifying a code when needed.
async function openAccountData(
  page: Page,
  session: ReaderPage,
  flow: ReaderFlow,
) {
  let state = await nextScreen(page, session, 0, true);
  if (state === "login") {
    const since = await signIn(page, session);
    state = await nextScreen(page, session, since, false);
  }
  if (state === "methods" || state === "code") {
    const method =
      state === "methods"
        ? await chooseMethod(page, session, flow)
        : "Bank verification";
    const since = await enterCode(page, session, flow, method);
    state = await session.next(accountData, since);
  }
  if (typeof state === "string") {
    throw new ConnectionError(
      "unavailable",
      `Rogers Bank showed "${state}" after sign-in.`,
    );
  }
  return state;
}

function linkedAccount(state: Response, expected: string) {
  const path = new URL(state.url()).pathname;
  const [, accountNumber = "", customerId = ""] =
    accountPath.exec(path) ?? incomplete();
  if (accountId(accountNumber) !== expected) incomplete();
  return { accountNumber, customerId };
}

async function readHistory(
  page: Page,
  state: Response,
  signal: AbortSignal,
  { accountNumber, customerId }: { accountNumber: string; customerId: string },
  expected: string,
) {
  const base = `${api}/corebank/v1/account/${accountNumber}/customer/${customerId}`;
  const detail = await readGet(page, state, new URL(base + "/detail"), signal);
  const { fromDate, toDate } = halifaxWindow(10);
  const query = new URLSearchParams({
    limit: "0",
    offset: "1",
    fromDate,
    toDate,
  });
  const activity = await readGet(
    page,
    state,
    new URL(base + "/transactions?" + query),
    signal,
  );
  return decode(() =>
    readAccounts(parseBankJson(detail), parseBankJson(activity), expected),
  );
}

export async function readLive(page: Page, ids: string[], flow: ReaderFlow) {
  const [expected] = ids;
  if (ids.length !== 1 || !expected) incomplete();
  await mobileChannel(page);
  return onBankPage({
    bank: "rogers-bank",
    page,
    flow,
    home: site + "/home",
    trusted: (url) => url.origin === site,
    record: (response) => {
      if (signedIn(response)) return "sign-in";
      if (codeSent(response) || codeChecked(response)) return "verification";
      if (accountData(response)) return "account-summary";
    },
    read: async (session) => {
      const captcha =
        'iframe[src^="https://www.google.com/recaptcha/api2/bframe"]';
      session.watchLocator(
        page.locator(captcha),
        new ConnectionError(
          "blocked",
          "Rogers Bank requires a browser security check.",
        ),
      );
      const state = await openAccountData(page, session, flow);
      session.stage("accounts");
      checkStatus(state.status(), state.headers()["retry-after"]);
      const account = linkedAccount(state, expected);
      session.signal.throwIfAborted();
      flow.connected();
      session.stage("history");
      return readHistory(page, state, session.signal, account, expected);
    },
  });
}
