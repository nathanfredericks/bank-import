import type { Locator, Page, Response } from "playwright";
import {
  ConnectionError,
  checkStatus,
  incomplete,
} from "../connection-errors.ts";
import type { ReaderFlow } from "../../sync/attempt.ts";
import type { PostedSnapshot } from "../../ynab/plan.ts";
import { halifaxWindow } from "../../shared/dates.ts";
import {
  askCode,
  checkResponse,
  credentials,
  decode,
  firstOf,
  onBankPage,
  sessionRestoreWait,
  type ReaderPage,
} from "../reader-page.ts";
import {
  bankRows,
  cardRows,
  linkedAccounts,
  transactions,
  type Account,
} from "./BMO.ts";
import { bankRequest, cardRequest, signInResult } from "./schemas.ts";

const site = "https://www1.bmo.com";
const accountsAddress = site + "/banking/digital/accounts";
const bankUrl =
  site + "/api/cdb/current-account/accountdetails/getBankAccountDetails";
const cardUrl =
  site + "/api/cdb/utility/cache/transient-extended-credit-card-data/get";
const credentialUrl = site + "/banking/services/signin/verifyCredential";
const summaryUrls = new Set([
  site +
    "/api/cdb/customer-product-and-service-directory/mysummary/getMySummary",
  site + "/api/cdb/contact-handler/session/initCDBSession",
]);

function isAccountSummary(r: Response) {
  return r.request().method() === "POST" && summaryUrls.has(r.url());
}
function isCredential(r: Response) {
  return r.request().method() === "POST" && r.url() === credentialUrl;
}
const isSignIn = (r: Response) => isAccountSummary(r) || isCredential(r);

const privacyNotice =
  "IMPORTANT: This code grants access to your accounts. It should always " +
  "be kept private. To proceed, you must confirm you will not provide this verification code " +
  "to anyone.";
const expiredCodeText = "Oops! This code expired. Please get a new code below.";

const loginId = (page: Page) =>
  page.getByRole("textbox", { name: "Card number or Login ID", exact: true });
const otpMethods = (page: Page) =>
  page.locator("app-select-otp-method").filter({ visible: true });

async function dismissCookieBanner(page: Page) {
  const root = page.locator("#onetrust-consent-sdk");
  const banner = root.getByRole("dialog", {
    name: "Cookie banner",
    exact: true,
  });
  await page.addLocatorHandler(
    banner,
    async () => {
      await banner
        .getByRole("button", {
          name: "Manage your preferences, Opens the preference center dialog",
          exact: true,
        })
        .click();
      await root
        .getByRole("dialog", { name: "Manage your preferences", exact: true })
        .getByRole("button", { name: "CONFIRM MY CHOICES", exact: true })
        .click();
    },
    { times: 1 },
  );
  return () => page.removeLocatorHandler(banner);
}

async function loginControls(page: Page, signal: AbortSignal) {
  const login = loginId(page);
  await login.waitFor({ signal, timeout: 5_000 });
  const form = page.locator("form").filter({ has: login });
  return {
    login,
    password: form.locator('input[type="password"]'),
    button: form.getByRole("button", { name: "Sign in", exact: true }),
    remember: form.getByRole("checkbox", { name: "Remember me", exact: true }),
  };
}

async function json(response: Response, signingIn = false): Promise<unknown> {
  checkStatus(response.status(), response.headers()["retry-after"], signingIn);
  const text = await response.text();
  return decode(() => JSON.parse(text));
}

// Resolves to an account summary, a text-message challenge screen, or the sign-in form.
async function discover(page: Page, session: ReaderPage) {
  const { signal, next } = session;
  const cached = session.cached(isAccountSummary);
  if (cached) return cached;
  const switcher = page
    .getByRole("button", { name: "Use a different account", exact: true })
    .or(
      page.getByRole("link", { name: "Use a different account", exact: true }),
    )
    .filter({ visible: true });
  const state = await firstOf<Response | "login" | "challenge">(signal, [
    (waiting) => next(isAccountSummary, 0, waiting),
    (waiting) =>
      loginId(page)
        .waitFor({ signal: waiting })
        .then(() => "login"),
    (waiting) =>
      switcher
        .first()
        .waitFor({ signal: waiting })
        .then(() => "login"),
    (waiting) =>
      otpMethods(page)
        .first()
        .waitFor({ signal: waiting })
        .then(() => "challenge"),
  ]);
  if (state !== "login") return state;
  // A restored page can show the sign-in form before its account summary arrives.
  try {
    return await next(isAccountSummary, 0, signal, sessionRestoreWait);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
  }
  if (await switcher.count()) await switcher.click({ signal });
  return "login" as const;
}

async function submitLogin(page: Page, session: ReaderPage, button: Locator) {
  session.stage("submit");
  const since = session.mark();
  await button.click({ signal: session.signal });
  session.stage("authentication");
  return firstOf<Response | "challenge">(session.signal, [
    (waiting) => session.next(isSignIn, since, waiting),
    (waiting) =>
      otpMethods(page)
        .first()
        .waitFor({ signal: waiting })
        .then(() => "challenge"),
  ]);
}

async function verifyBySms(page: Page, session: ReaderPage, flow: ReaderFlow) {
  const { signal } = session;
  const methods = otpMethods(page);
  await methods.waitFor({ signal });
  const method = await flow.choose(["Text message"]);
  signal.throwIfAborted();
  session.stage("notice");
  await methods
    .getByRole("checkbox", { name: privacyNotice, exact: true })
    .check({ signal });
  await methods
    .getByRole("radio", { name: /^SMS text(?:\s|$)/ })
    .check({ signal });
  session.stage("delivery");
  await methods
    .getByRole("button", { name: "SEND CODE", exact: true })
    .click({ signal });
  flow.progress("Waiting for BMO's code screen");

  const form = page.locator("app-enter-otp-code").filter({ visible: true });
  const field = form.locator('input[name="login-otpCode-input"]');
  session.watchLocator(
    form.getByText(expiredCodeText, { exact: true }),
    new ConnectionError(
      "expired",
      "BMO's verification code expired. Start a new connection.",
    ),
  );
  session.stage("code");
  await field.waitFor({ signal });
  const code = await askCode(flow, method, 6);
  await field.fill(code, { signal });
  // The field keeps its invalid flag until a debounced input event clears it.
  await form
    .locator('input[name="login-otpCode-input"][aria-invalid="true"]')
    .waitFor({ state: "hidden", signal });
  await form
    .getByRole("checkbox", { name: "Trust this device", exact: true })
    .uncheck({ signal });

  session.stage("verification");
  const since = session.mark();
  const [response] = await Promise.all([
    firstOf<Response>(signal, [
      (waiting) => session.next(isAccountSummary, since, waiting, 15_000),
      (waiting) =>
        form
          .locator("fdc-inline-error")
          .getByText("Please enter a valid code.", { exact: true })
          .waitFor({ signal: waiting })
          .then((): never => {
            throw new ConnectionError(
              "unavailable",
              "BMO rejected the verification code.",
            );
          }),
    ]),
    form
      .getByRole("button", { name: "CONFIRM", exact: true })
      .click({ signal }),
  ]);
  return response;
}

function isActivity(response: Response, card: boolean) {
  const url = card ? cardUrl : bankUrl;
  return response.url() === url && response.request().method() === "POST";
}

type Window = ReturnType<typeof halifaxWindow>;

// The account page asks for its own activity; this reads that response after
// checking the page asked for the window and account we expect.
async function openActivity(page: Page, account: Account, signal: AbortSignal) {
  const cards = page
    .locator("app-accounts-list-group-item")
    .filter({ visible: true });
  await cards.first().waitFor({ signal, timeout: 10_000 });
  const matches = await cards.evaluateAll(
    (nodes, expected) =>
      nodes.flatMap((node, index) => {
        const name = node.querySelector(".account-name")?.textContent?.trim();
        const digits = node
          .querySelector(".account-number")
          ?.textContent?.replace(/\D/g, "");
        return name === expected.name && digits === expected.lastFour
          ? [index]
          : [];
      }),
    { name: account.name, lastFour: account.lastFour },
  );
  const [index] = matches;
  if (matches.length !== 1 || index === undefined) {
    throw new ConnectionError(
      "unavailable",
      "BMO did not show exactly one matching account.",
    );
  }
  const [response] = await Promise.all([
    page.waitForResponse((r) => isActivity(r, account.card), {
      signal,
      timeout: 15_000,
    }),
    cards.nth(index).getByRole("link").click({ signal, timeout: 15_000 }),
  ]);
  checkResponse(response);
  return response;
}

async function requireNinetyDayFilter(page: Page, signal: AbortSignal) {
  const options = { signal, timeout: 10_000 };
  const dialog = page.getByRole("dialog", {
    name: "Filter transactions",
    exact: true,
  });
  await page
    .getByRole("button", { name: "FILTER", exact: true })
    .click(options);
  const range = dialog
    .getByRole("radiogroup", { name: "Filter by date", exact: true })
    .getByRole("radio", { name: "90 days", exact: true });
  const covered = await range.isChecked(options);
  await dialog
    .getByRole("button", { name: "Close", exact: true })
    .click(options);
  await dialog.waitFor({ ...options, state: "hidden" });
  if (!covered) {
    throw new ConnectionError(
      "incomplete",
      "BMO's credit-card activity filter is not set to 90 days.",
    );
  }
}

async function readBank(response: Response, account: Account, window: Window) {
  const { BodyRq } = decode(
    () =>
      bankRequest.parse(response.request().postDataJSON())
        .GetBankAccountDetailsRq,
  );
  if (
    BodyRq.accountIndex !== String(account.index) ||
    BodyRq.filterFromDate !== window.fromDate ||
    BodyRq.filterToDate !== window.toDate
  ) {
    throw new ConnectionError(
      "incomplete",
      "BMO's bank request is not for the expected window.",
    );
  }
  return bankRows(await response.text());
}

async function readCard(
  page: Page,
  response: Response,
  account: Account,
  window: Window,
  signal: AbortSignal,
) {
  const request = decode(() =>
    cardRequest.parse(response.request().postDataJSON()),
  );
  if (
    request.accountIndex !== String(account.index) ||
    request.fromDate !== window.fromDate ||
    request.toDate !== window.toDate
  ) {
    throw new ConnectionError(
      "incomplete",
      "BMO's card request is not for the expected window.",
    );
  }
  const rows = cardRows(await response.text(), account);
  await requireNinetyDayFilter(page, signal);
  return rows;
}

async function readAccounts(
  page: Page,
  session: ReaderPage,
  flow: ReaderFlow,
  summary: Response,
  ids: string[],
) {
  const { signal } = session;
  checkResponse(summary);
  const text = await summary.text();
  const accounts = linkedAccounts(
    decode(() => JSON.parse(text)),
    ids,
  );
  if (page.url() !== accountsAddress) {
    await page.waitForURL(accountsAddress, {
      signal,
      waitUntil: "commit",
      timeout: 15_000,
    });
  }
  signal.throwIfAborted();
  flow.connected();
  session.stage("history");
  flow.progress("Reading BMO account activity.");

  const window = halifaxWindow(90);
  const result = [];
  for (const account of accounts) {
    const response = await openActivity(page, account, signal);
    const rows = account.card
      ? await readCard(page, response, account, window, signal)
      : await readBank(response, account, window);
    result.push({
      id: account.id,
      transactions: transactions(rows, window.fromDate, window.toDate),
    });
    signal.throwIfAborted();
    const home = await page.goto(accountsAddress, {
      signal,
      waitUntil: "domcontentloaded",
    });
    if (home) checkResponse(home);
  }
  return { kind: "posted", accounts: result } satisfies PostedSnapshot;
}

async function signIn(page: Page, session: ReaderPage, flow: ReaderFlow) {
  const { signal } = session;
  const { username, password } = credentials();
  const controls = await loginControls(page, signal);
  flow.progress("Signing in to BMO.");
  session.stage("username");
  await controls.login.fill(username, { signal });
  await controls.remember.check({ signal });
  session.stage("password");
  await controls.password.fill(password, { signal });
  return submitLogin(page, session, controls.button);
}

// Resolves the sign-in outcome to the account summary, going through the code screen if asked.
async function accountSummary(
  page: Page,
  session: ReaderPage,
  flow: ReaderFlow,
  outcome: Response | "challenge",
) {
  if (outcome === "challenge") return verifyBySms(page, session, flow);
  if (!isCredential(outcome)) return outcome;
  const raw = await json(outcome, true);
  const { mfaAction, isOTPSignIn } = decode(() => signInResult.parse(raw))
    .VerifyCredentialRs.BodyRs;
  if (mfaAction === "C" && isOTPSignIn === "Y")
    return verifyBySms(page, session, flow);
  if (mfaAction === "" || mfaAction === "A") {
    return session.next(isAccountSummary, session.after(outcome));
  }
  throw new ConnectionError(
    "unavailable",
    `BMO sign-in returned mfaAction "${mfaAction}" with isOTPSignIn "${isOTPSignIn}".`,
  );
}

export async function readLive(page: Page, ids: string[], flow: ReaderFlow) {
  if (!ids.length || new Set(ids).size !== ids.length) incomplete();
  const removeCookieHandler = await dismissCookieBanner(page);
  return onBankPage({
    bank: "bmo",
    page,
    flow,
    home: accountsAddress,
    trusted: (url) => url.origin === site,
    record: (response) => {
      if (isAccountSummary(response)) return "account-summary";
      if (isCredential(response)) return "sign-in";
    },
    read: async (session) => {
      session.watchLocator(
        page.getByRole("heading", {
          name: "Your session has timed out",
          exact: true,
        }),
        new ConnectionError("expired", "BMO's sign-in session timed out."),
      );
      const state = await discover(page, session);
      let outcome: Response | "challenge";
      if (state === "login") {
        outcome = await signIn(page, session, flow);
      } else {
        session.stage("authentication");
        outcome = state;
      }
      const summary = await accountSummary(page, session, flow, outcome);
      session.stage("accounts");
      return readAccounts(page, session, flow, summary, ids);
    },
  }).finally(removeCookieHandler);
}
