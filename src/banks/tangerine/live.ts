import { setTimeout as delay } from "node:timers/promises";
import type { Page, Request, Response } from "playwright";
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
  firstOf,
  onBankPage,
  sessionRestoreWait,
  type ReaderPage,
} from "../reader-page.ts";
import {
  readAccounts,
  validateAccounts,
  type ActivityPage,
} from "./Tangerine.ts";
import { activityPage, parseTangerineJson } from "./schemas.ts";

const site = "https://www.tangerine.ca";
const api = "https://secure.tangerine.ca";
const summaryPath = "/web/rest/pfm/v1/accounts";
const activityPath = "/web/rest/pfm/v1/transactions";
const authPrefix = "/web/wbff/wbff-auth-bff/v2/login/";
const authPaths = ["cif", "password", "otp/verify", "poll"].map(
  (path) => authPrefix + path,
);
const home = site + "/app/#/accounts?locale=en_CA";
const login = site + "/app/#/login/login-id?locale=en_CA";
const startDate = dateSetting("TANGERINE_START_DATE");
const approved = "I've approved in Tangerine app";

const isAuthRequest = (url: URL) =>
  url.origin === api && url.pathname.startsWith(authPrefix);

type Screen = "username" | "password" | "code" | "approval";
const screens = new Map<Screen, string>([
  ["username", "tngx-login-user-id"],
  ["password", "tngx-login-password"],
  ["code", "tngx-login-otp"],
  ["approval", "tngx-login2-sv-component"],
]);

const ownerAction = () => ownerActionRequired("tangerine");
const unexpected = () => unexpectedPage("tangerine");
const control = (page: Page, selector: string, editable = false) =>
  requireUsable(visible(page.locator(selector)), unexpected, editable);

function isGet(response: Response, path: string) {
  const url = new URL(response.url());
  return (
    url.origin === api &&
    url.pathname === path &&
    response.request().method() === "GET"
  );
}
const isSummary = (r: Response) =>
  isGet(r, summaryPath) && new URL(r.url()).search === "";
function isAuthentication(request: Request, paths = authPaths) {
  const url = new URL(request.url());
  return (
    url.origin === api &&
    request.method() === "POST" &&
    paths.includes(url.pathname)
  );
}
const isPasswordSubmission = (r: Request) =>
  isAuthentication(r, [authPrefix + "password"]);
function isActivityPage(
  response: Response,
  numbers: string[],
  window: PostedWindow,
  skip: number,
) {
  if (!isGet(response, activityPath)) return false;
  const query = new URL(response.url()).searchParams;
  const requested = (query.get("accountIdentifiers") ?? "").split(",");
  const from = query.get("periodFrom");
  const to = query.get("periodTo");
  return (
    requested.length === numbers.length &&
    numbers.every((number) => requested.includes(number)) &&
    from !== null &&
    from.slice(0, 10) <= window.start &&
    to !== null &&
    to.slice(0, 10) >= window.end &&
    query.get("skip") === String(skip)
  );
}
function trusted(url: URL) {
  return (
    (url.origin === site || url.origin === api) &&
    !url.username &&
    !url.password
  );
}

async function currentScreen(page: Page) {
  if (!trusted(new URL(page.url()))) ownerAction();
  const found: Screen[] = [];
  for (const [screen, selector] of screens) {
    if (await visible(page.locator(selector)).count()) found.push(screen);
  }
  if (found.length > 1) unexpected();
  return found[0];
}

// Resolves with the account summary response or the first allowed screen. The previous
// screen stays up briefly after its form is submitted.
function awaitScreen(
  page: Page,
  session: ReaderPage,
  allowed: Screen[],
  since: number,
  {
    previous,
    settle = 0,
    captcha,
  }: { previous?: Screen; settle?: number; captcha?: CaptchaRun } = {},
) {
  const started = Date.now();
  const signal = AbortSignal.any([session.signal, AbortSignal.timeout(45_000)]);
  return firstOf<Response | Screen>(signal, [
    (waiting) => session.next(isSummary, since, waiting),
    async (waiting) => {
      for (;;) {
        // Tangerine can add a CAPTCHA after a form submission, so check before deciding
        // which screen is active.
        if (captcha) {
          await captcha
            .solveAndAttach(isAuthRequest, ["Captcha", "captcha"], waiting)
            .catch(captchaBlocked);
        }
        const screen = await currentScreen(page);
        if (screen && Date.now() - started >= settle) {
          if (allowed.includes(screen)) return screen;
          if (screen !== previous) ownerAction();
        }
        await delay(75, undefined, { signal: waiting });
      }
    },
  ]);
}

async function checkAuthentication(response: Response) {
  const failure = z
    .object({ errorCode: z.string() })
    .safeParse(await response.json());
  if (failure.success) {
    const { errorCode } = failure.data;
    if (/captcha/i.test(errorCode)) {
      throw new ConnectionError(
        "blocked",
        "Tangerine requires a CAPTCHA that could not be completed.",
      );
    }
    const badLogin = errorCode === "INVALID_PERSONAL_CIF_OR_PASSWORD";
    if (badLogin && isPasswordSubmission(response.request())) {
      throw new ConnectionError(
        "credentials",
        "Tangerine declined the saved login.",
      );
    }
    throw new ConnectionError(
      "unavailable",
      `Tangerine sign-in failed with ${errorCode}.`,
    );
  }
  const retryAfter = response.headers()["retry-after"];
  checkStatus(
    response.status(),
    retryAfter,
    isPasswordSubmission(response.request()),
  );
}

async function submitUsername(
  page: Page,
  session: ReaderPage,
  username: string,
  captcha: CaptchaRun,
) {
  const user = await control(
    page,
    "tngx-login-user-id form #login-user-id-input",
    true,
  );
  session.stage("username");
  await user.fill(username, { signal: session.signal });
  const next = await control(
    page,
    "tngx-login-user-id #login-user-id-submit-button",
  );
  await captcha
    .solveAndAttach(isAuthRequest, ["Captcha", "captcha"])
    .catch(captchaBlocked);
  const since = session.mark();
  await next.click({ signal: session.signal });
  return awaitScreen(page, session, ["password"], since, {
    previous: "username",
    captcha,
  });
}

async function submitPassword(
  page: Page,
  session: ReaderPage,
  password: string,
  captcha: CaptchaRun,
) {
  const field = await control(
    page,
    "tngx-login-password form input[type=password]",
    true,
  );
  const submit = await control(
    page,
    "tngx-login-password #login-pin-submit-button",
  );
  session.stage("password");
  await field.fill(password, { signal: session.signal });
  await captcha
    .solveAndAttach(isAuthRequest, ["Captcha", "captcha"])
    .catch(captchaBlocked);
  const since = session.mark();
  await submit.click({ signal: session.signal });
  session.stage("authentication");
  const found = await awaitScreen(page, session, ["code", "approval"], since, {
    previous: "password",
    captcha,
  });
  return { found, since };
}

async function awaitApproval(
  session: ReaderPage,
  flow: ReaderFlow,
  since: number,
) {
  session.stage("methods");
  const message =
    "Approve this sign-in in your Tangerine app, then continue here.";
  await flow.choose([approved], message);
  session.signal.throwIfAborted();
  flow.progress("Approve this sign-in in your Tangerine app.");
  session.stage("verification");
  // The attempt's own timer bounds the wait for the owner to approve.
  return session.next(isSummary, since, session.signal, 0);
}

async function enterCode(
  page: Page,
  session: ReaderPage,
  flow: ReaderFlow,
  captcha: CaptchaRun,
) {
  session.stage("code");
  await captcha
    .solveAndAttach(isAuthRequest, ["Captcha", "captcha"])
    .catch(captchaBlocked);
  const code = await control(page, "tngx-login-otp #login-otp-input", true);
  // Checking "remember this device" would register the importer's browser with the bank.
  const remember = visible(
    page.locator('tngx-login-otp input[type="checkbox"]'),
  );
  if ((await remember.count()) !== 1 || (await remember.isChecked()))
    ownerAction();
  await code.fill(await askCode(flow, "Text message", 6), {
    signal: session.signal,
  });
  const confirm = await control(
    page,
    "tngx-login-otp #login-otp-submit-button",
  );
  const since = session.mark();
  await confirm.click({ signal: session.signal });
  session.stage("verification");
  return session.next(isSummary, since, session.signal);
}

async function signIn(
  page: Page,
  session: ReaderPage,
  flow: ReaderFlow,
  captcha: CaptchaRun,
) {
  const { username, password } = credentials();
  if (await visible(page.locator("#login-user-id-saved-ids")).count())
    ownerAction();
  const afterUsername = await submitUsername(
    page,
    session,
    username,
    captcha,
  );
  if (typeof afterUsername !== "string") return afterUsername;
  const { found, since } = await submitPassword(
    page,
    session,
    password,
    captcha,
  );
  if (typeof found !== "string") return found;
  if (found === "approval") return awaitApproval(session, flow, since);
  return enterCode(page, session, flow, captcha);
}

// The activity request only fires when the date range changes, so an already-selected
// All Dates range is reselected after a different one.
async function chooseAllDates(page: Page, session: ReaderPage) {
  const { signal } = session;
  session.stage("history");
  await (await control(page, "#menu_transactionsPage")).click({ signal });
  const filters = visible(
    page.locator("#transactionFiltersMobile_showFilters"),
  );
  await filters.waitFor({ signal, timeout: 15_000 });
  await (await requireUsable(filters, unexpected)).click({ signal });
  const radio = (name: string) =>
    page.getByRole("radio", { name, exact: true }).filter({ visible: true });
  const allDates = radio("All Dates");
  await allDates.waitFor({ signal });
  if (await allDates.isChecked()) {
    await (
      await requireUsable(radio("Last 30 Days"), unexpected)
    ).check({ signal });
  }
  const since = session.mark();
  await (await requireUsable(allDates, unexpected)).check({ signal });
  await (
    await control(page, "#transactionFiltersMobile_done")
  ).click({ signal });
  return since;
}

async function loadMoreActivity(page: Page) {
  const loader = visible(page.locator("tngx-legacy-lazy-loader"));
  await requireUsable(loader, unexpected);
  await loader.scrollIntoViewIfNeeded({ timeout: 10_000 });
  const box = await loader.boundingBox();
  if (!box) incomplete();
  await page.mouse.move(box.x + box.width / 2, Math.max(0, box.y));
  await page.mouse.wheel(0, 800);
}

async function nextActivityPage(
  session: ReaderPage,
  numbers: string[],
  window: PostedWindow,
  since: number,
  skip: number,
) {
  const matches = (candidate: Response) =>
    isActivityPage(candidate, numbers, window, skip);
  const response = await session.next(matches, since, session.signal);
  checkStatus(response.status(), response.headers()["retry-after"]);
  const text = await response.text();
  return decode(() => activityPage.parse(parseTangerineJson(text)));
}

// Sign-in responses fail the read once sign-in starts; earlier ones belong to the restore.
function trackResponses(
  page: Page,
  signing: { started: boolean },
  stop: AbortController,
) {
  const awaited = [summaryPath, activityPath, ...authPaths];
  const onResponse = (response: Response) => {
    if (signing.started && isAuthentication(response.request())) {
      void checkAuthentication(response).catch((error: unknown) =>
        stop.abort(error),
      );
    }
  };
  const onRequestFailed = (request: Request) => {
    const { origin, pathname } = new URL(request.url());
    if (!signing.started || origin !== api || !awaited.includes(pathname))
      return;
    stop.abort(
      new ConnectionError("unavailable", "A Tangerine request did not complete."),
    );
  };
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  return () => {
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
  };
}

// Returns the account summary response, signing in first when the saved session is gone.
async function openSummary(
  page: Page,
  session: ReaderPage,
  flow: ReaderFlow,
  signing: { started: boolean },
  captcha: CaptchaRun,
) {
  let found = await awaitScreen(page, session, ["username"], 0, {
    settle: sessionRestoreWait,
    captcha,
  });
  if (typeof found === "string") {
    // Sign in from the login page itself, not from the form under the accounts route.
    await page.goto(login, {
      waitUntil: "domcontentloaded",
      signal: session.signal,
    });
    found =
      session.cached(isSummary) ??
      (await awaitScreen(page, session, ["username"], 0, { captcha }));
  }
  if (typeof found === "string") {
    signing.started = true;
    found = await signIn(page, session, flow, captcha);
  }
  if (typeof found === "string") incomplete();
  return found;
}

async function readActivityPages(
  page: Page,
  session: ReaderPage,
  numbers: string[],
  window: PostedWindow,
) {
  let since = await chooseAllDates(page, session);
  let latest = await nextActivityPage(session, numbers, window, since, 0);
  const pages: [ActivityPage, ...ActivityPage[]] = [latest];
  let count = latest.transactions.length;
  while (count < pages[0].meta.totalCount) {
    if (!latest.transactions.length) incomplete();
    since = session.mark();
    await loadMoreActivity(page);
    latest = await nextActivityPage(session, numbers, window, since, count);
    pages.push(latest);
    count += latest.transactions.length;
  }
  return pages;
}

export function readLive(page: Page, expectedIds: string[], flow: ReaderFlow) {
  const window = postedWindow("TANGERINE_START_DATE", startDate);
  const stop = new AbortController();
  const signing = { started: false };
  const stopTracking = trackResponses(page, signing, stop);
  return onBankPage({
    bank: "tangerine",
    page,
    flow,
    home,
    trusted,
    signal: stop.signal,
    record: (response) => {
      if (isSummary(response)) return "account-summary";
      if (isGet(response, activityPath)) return "activity";
      if (isAuthentication(response.request())) return "sign-in";
    },
    read: async (session) => {
      const captcha = new CaptchaRun(page, {
        bank: "tangerine",
        signal: session.signal,
        onProgress: flow.progress,
      });
      const found = await openSummary(page, session, flow, signing, captcha);
      session.stage("accounts");
      checkStatus(found.status(), found.headers()["retry-after"]);
      const summary = await found.text();
      const accounts = decode(() =>
        validateAccounts(parseTangerineJson(summary), expectedIds),
      );
      session.signal.throwIfAborted();
      flow.connected();
      signing.started = true;
      const numbers = accounts.map((account) => account.number);
      const pages = await readActivityPages(page, session, numbers, window);
      return decode(() =>
        readAccounts(accounts, pages, window.start, window.end),
      );
    },
  }).finally(stopTracking);
}
