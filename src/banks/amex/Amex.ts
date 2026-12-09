// American Express: signs in on the Canadian site and reads each card's posted activity since AMEX_START_DATE.
import { failures } from "../../shared/messages.ts";
import type { Locator, Page, Request, Response } from "playwright-core";
import transit from "transit-js";
import type { z } from "zod";
import {
  dateSetting,
  postedWindow,
  type PostedWindow,
} from "../../shared/dates.ts";
import type { TransactionsSyncResult } from "../../shared/sync-result.ts";
import { hashedImportId, parse } from "../Bank.ts";
import { BrowserBank, captchaChallenge, type Endpoint } from "../BrowserBank.ts";
import {
  checkStatus,
  ConnectionError,
  incomplete,
  actionRequiredAtBank,
  unexpectedPage,
} from "../connection-errors.ts";
import { milliunits } from "../money.ts";
import { activityPage, discovery, loginResult, type card } from "./schemas.ts";

// Read on load, so a missing setting stops the sync container at startup.
const startDate = dateSetting("AMEX_START_DATE");
const web = "https://www.americanexpress.com";
const global = "https://global.americanexpress.com";
const loginEndpoint = global + "/myca/logon/canlac/action/login";
const activityEndpoint =
  "https://functions.americanexpress.com/ReadAccountActivity.web.v1";
// The dashboard sends signed-out visitors to the US login page; only the Canadian one signs in.
const usLoginPath = "/en-us/account/login";
const canadianLoginPath = "/en-ca/account/login";
const screenTimeout = 30_000;
const pageSize = 100;
const inactivityNotice =
  "For your safety, we logged you out automatically after 5 minutes of inactivity. " +
  "Please log in again.";

type Screen = "login" | "methods" | "code" | "trust";

// Amex's deliveryMethod values and the names the connections page shows for them.
const codeMethods: Record<string, CodeMethod | undefined> = {
  EMAIL: "Email",
  SMS: "Text message",
};
type CodeMethod = "Email" | "Text message";

type AmexCard = z.infer<typeof card>;
type AmexPage = z.infer<typeof activityPage>;

export class Amex extends BrowserBank {
  protected readonly bank = "amex";
  protected readonly home = global + "/dashboard";

  // Login replies fail the sync only once our own credentials are submitted.
  private credentialsSubmitted = false;
  // AMEX_START_DATE (inclusive) through today in Halifax.
  private readonly window = postedWindow("AMEX_START_DATE", startDate);
  private stopWatching = () => {};

  protected isTrusted(url: URL) {
    return (
      (url.origin === web || url.origin === global) &&
      !url.username &&
      !url.password
    );
  }

  protected endpointOf(response: Response): Endpoint | undefined {
    if (isSummary(response)) return "account-summary";
    if (isActivity(response)) return "activity";
    if (isLogin(response)) return "sign-in";
  }

  protected override async prepareTab() {
    const onResponse = (response: Response) => {
      if (
        this.credentialsSubmitted &&
        isLogin(response) &&
        isCredentialSubmission(response.request())
      ) {
        void checkLogin(response).catch((error: unknown) =>
          this.stopWith(error),
        );
      }
    };
    this.page.on("response", onResponse);
    this.stopWatching = () => {
      this.page.off("response", onResponse);
    };
  }

  // Once our credentials are submitted, a login request that gets no answer fails the sync.
  protected override failsOnRequestFailure(request: Request) {
    return this.credentialsSubmitted && request.url() === loginEndpoint;
  }

  protected override async cleanUpTab() {
    this.stopWatching();
  }

  // Moves through whichever sign-in screens the bank shows until the dashboard opens.
  protected async login() {
    this.failOnSight(
      this.page.locator(captchaChallenge),
      new ConnectionError("blocked", failures.securityCheck),
    );
    let screen = await this.nextScreen(["login", "methods", "code", "trust"], {
      summary: true,
      restoring: true,
      canadianEntry: true,
    });
    if (screen === "canadian-entry") {
      this.stage("navigation");
      await this.page.goto(web + canadianLoginPath, {
        waitUntil: "domcontentloaded",
        signal: this.signal,
        timeout: 45_000,
      });
      screen = await this.nextScreen(["login", "methods", "code", "trust"], {
        summary: true,
        restoring: true,
      });
    }
    this.failOnSight(
      this.page.getByText(inactivityNotice, { exact: true }),
      new ConnectionError("expired", failures.sessionExpired, {
        detail: "ended after inactivity",
      }),
    );
    if (screen === "login") {
      const since = this.mark();
      await this.signIn();
      screen = await this.nextScreen(["methods", "code", "trust"], {
        summary: true,
        since,
      });
    }
    if (screen === "methods") {
      await this.requestCode();
      screen = await this.nextScreen(["code"]);
    }
    if (screen === "code") {
      const since = this.mark();
      await this.enterCode();
      screen = await this.nextScreen(["trust"], { summary: true, since });
    }
    if (screen === "trust") {
      const since = this.mark();
      await this.trustDevice();
      screen = await this.nextScreen([], { summary: true, since });
    }
    if (typeof screen === "string") unexpectedPage();
    // The dashboard response proves sign-in only once the page itself is on the dashboard
    // site; its navigation can commit a moment after the response arrives.
    await this.page.waitForURL((url) => url.origin === global, {
      waitUntil: "commit",
      signal: this.signal,
      timeout: screenTimeout,
    });
    return screen;
  }

  // Waits for one of `accept` or, with `summary`, the dashboard. A verification question
  // other than the code is blocked. `restoring` gives a saved session time to replace the
  // login form; `canadianEntry` also watches for the US login page.
  private async nextScreen(
    accept: Screen[],
    {
      summary = false,
      since = 0,
      restoring = false,
      canadianEntry = false,
    }: {
      summary?: boolean;
      since?: number;
      restoring?: boolean;
      canadianEntry?: boolean;
    } = {},
  ): Promise<Screen | "question" | "canadian-entry" | Response> {
    const all = signInScreens(this.page);
    const screens = Object.fromEntries(
      [...accept, "question" as const].map((name) => [name, all[name]]),
    ) as Record<Screen | "question", Locator>;
    const stop = new AbortController();
    const waits: Promise<Screen | "question" | "canadian-entry" | Response>[] =
      [
        this.waitForScreen(screens, {
          summary: summary ? isOpenDashboard : undefined,
          since,
          restoreWait: restoring ? undefined : 0,
          timeout: screenTimeout,
        }),
      ];
    if (canadianEntry) {
      waits.push(
        this.page
          .waitForURL((url) => isWebPage(url, usLoginPath), {
            waitUntil: "commit",
            signal: AbortSignal.any([this.signal, stop.signal]),
            timeout: screenTimeout,
          })
          .then(() => "canadian-entry" as const),
      );
    }
    try {
      const found = await Promise.race(waits);
      if (found === "question") actionRequiredAtBank();
      // Only the Canadian login page signs in.
      if (
        found === "login" &&
        !isWebPage(new URL(this.page.url()), canadianLoginPath)
      ) {
        unexpectedPage();
      }
      return found;
    } finally {
      stop.abort();
    }
  }

  private async signIn() {
    const page = this.page;
    const signal = this.signal;
    this.stage("username");
    if (await visible(page.getByRole("dialog")).count()) {
      actionRequiredAtBank();
    }
    const form = await this.expectControl(loginForm(page), "sign-in form");
    const userField = await this.expectControl(
      visible(form.locator("#eliloUserID")),
      "user ID field",
      { editable: true },
    );
    const passwordField = await this.expectControl(
      visible(form.locator('#eliloPassword[type="password"]')),
      "password field",
      { editable: true },
    );
    const submit = await this.expectControl(
      visible(form.locator('#loginSubmit[type="submit"]')),
      "sign-in button",
    );
    const { username, password } = this.credentials();
    await userField.fill(username, { signal });
    this.stage("password");
    await passwordField.fill(password, { signal });
    this.stage("submit");
    this.credentialsSubmitted = true;
    await submit.click({ signal });
  }

  // The channel the code was sent to, once the owner has picked it.
  private codeMethod?: CodeMethod;

  // Amex says the code is only sent to the channel chosen here, so the owner picks it.
  private async requestCode() {
    const signal = this.signal;
    this.stage("methods");
    const form = await this.expectControl(
      moduleForm(this.page, "identity-components-otp"),
      "verification method form",
    );
    // Each radio's value names its channel; the first enabled one of each kind is offered.
    const radios: Partial<Record<CodeMethod, Locator>> = {};
    const seen: string[] = [];
    for (const radio of await visible(
      form.locator('input[type="radio"]'),
    ).all()) {
      if (!(await radio.isEnabled())) continue;
      const option = JSON.parse(String(await radio.getAttribute("value"))) as {
        deliveryMethod?: unknown;
      };
      const kind = String(option.deliveryMethod);
      seen.push(kind);
      const method = codeMethods[kind];
      if (method) radios[method] ??= radio;
    }
    const offered = (Object.keys(radios) as CodeMethod[]).sort();
    // The channel names only, never the masked address or number.
    console.error(JSON.stringify({ event: "amex_code_methods", seen }));
    if (!offered.length) actionRequiredAtBank();
    const method = await this.chooseMfaMethod(offered);
    this.codeMethod = method;
    // The page draws its own radio over the input, so the click skips Playwright's
    // "receives events" check; check() still confirms the radio ended up selected.
    await radios[method]?.check({ signal, force: true });
    this.stage("delivery");
    const next = await this.expectControl(
      form.getByRole("button", { name: "Continue", exact: true }),
      "verification method form",
    );
    await next.click({ signal });
  }

  private async enterCode() {
    this.stage("code");
    const field = await this.expectControl(
      codeField(this.page),
      "verification code field",
      { editable: true },
    );
    const code = await this.askMfaCode(this.codeMethod ?? "Email", 6);
    await field.fill(code, { signal: this.signal });
    this.stage("verification");
    const next = await this.expectControl(
      question(this.page).getByRole("button", { name: "Continue", exact: true }),
      "verification code form",
    );
    await next.click({ signal: this.signal });
  }

  // Continues with "trust this device" ticked, so later syncs from this profile skip the code.
  private async trustDevice() {
    const what = "trust device form";
    const form = await this.expectControl(moduleForm(this.page, "trust"), what);
    await this.expectControl(
      form.getByRole("heading", {
        name: "Security Verification: Trust Device",
        exact: true,
      }),
      what,
    );
    const trust = await this.expectControl(
      visible(form.locator('#trustDevice[type="checkbox"]')),
      what,
    );
    const deviceName = await this.expectControl(
      visible(form.locator("#device-name-input")),
      what,
    );
    // Its label sits over the checkbox, as with the code method radios.
    await trust.check({ signal: this.signal, force: true });
    if (!(await deviceName.inputValue())) {
      await deviceName.fill("Bank Import", { signal: this.signal });
    }
    const next = await this.expectControl(
      form.getByRole("button", { name: "Continue", exact: true }),
      what,
    );
    await next.click({ signal: this.signal });
  }

  protected async readAccounts(dashboard: Response) {
    const cards = this.matchAccounts(
      dashboardCards(await dashboard.text()),
      (card) => card.account_key,
    );
    this.connected();
    this.stage("history");
    const accounts = [];
    for (const match of cards) {
      const pages = await this.readActivity(match.account);
      accounts.push(cardActivity(match, pages, this.window));
    }
    return { kind: "posted", accounts } satisfies TransactionsSyncResult;
  }

  // Opens the card's posted activity, page by page, until every row Amex counted is read.
  private async readActivity(card: AmexCard) {
    const pages: AmexPage[] = [];
    let count = 0;
    let total = 0;
    do {
      const route = new URL("/activity", global);
      route.search = new URLSearchParams({
        account_key: card.account_key,
        startDate: this.window.start,
        endDate: this.window.end,
        status: "posted",
        ...(pages.length ? { page: String(pages.length + 1) } : {}),
      }).toString();
      const since = this.mark();
      const [response] = await Promise.all([
        this.waitForResponse(isActivity, { since }),
        this.page.goto(route.href, {
          waitUntil: "domcontentloaded",
          signal: this.signal,
        }),
      ]);
      checkStatus(response.status(), response.headers()["retry-after"]);
      const latest = parse(activityPage, await this.readJson(response));
      const latestCount = latest.activityData.data.reduce(
        (sum, group) => sum + group.transactions.length,
        0,
      );
      if (!pages.length) total = latest.activityData.totalTransactionCount;
      if (!latestCount && count < total) incomplete();
      pages.push(latest);
      count += latestCount;
    } while (count < total);
    return pages;
  }
}

function visible(locator: Locator) {
  return locator.filter({ visible: true });
}
function moduleForm(page: Page, name: string) {
  return visible(page.locator(`[data-module-name="${name}"] form`));
}
function loginForm(page: Page) {
  return visible(page.locator("#LoginComponent form"));
}
function question(page: Page) {
  return moduleForm(page, "identity-components-question");
}
function codeField(page: Page) {
  return question(page)
    .locator('#question-input[autocomplete="one-time-code"]')
    .and(question(page).getByLabel("Verification Code", { exact: true }))
    .filter({ visible: true });
}
// The one-time code input, labelled "Verification Code", relative to its question form.
function codeInput(page: Page) {
  return page
    .locator('#question-input[autocomplete="one-time-code"]')
    .and(page.getByLabel("Verification Code", { exact: true }));
}

function signInScreens(page: Page): Record<Screen | "question", Locator> {
  return {
    login: loginForm(page),
    methods: moduleForm(page, "identity-components-otp"),
    code: codeField(page),
    trust: moduleForm(page, "trust"),
    // Any other verification question needs the owner, including the code input under
    // a different label.
    question: question(page).filter({
      has: page.locator("input"),
      hasNot: codeInput(page),
    }),
  };
}

function isWebPage(url: URL, path: string) {
  return url.origin === web && url.pathname === path;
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
// A redirect to sign-in is not an open dashboard.
function isOpenDashboard(response: Response) {
  return isSummary(response) && response.ok();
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
    throw new ConnectionError("unavailable", failures.unexpectedReply, {
      detail: `sign-in reply: HTTP ${response.status()}, keys ${keys}`,
    });
  }
  if ("errorCode" in result.data) {
    // The reply's field names and its own message text; it names no account or login.
    const reply = body as Record<string, unknown>;
    console.error(
      JSON.stringify({
        event: "amex_login_refused",
        errorCode: result.data.errorCode,
        keys: Object.keys(reply),
        message:
          typeof reply.errorMessage === "string"
            ? reply.errorMessage.slice(0, 300)
            : typeof reply.message === "string"
              ? reply.message.slice(0, 300)
              : null,
      }),
    );
    checkLoginCode(result.data.errorCode);
  }
}

// Throws the error a sign-in errorCode means. LGON013 asks for the verification code
// that follows; captcha codes mean a browser check this importer can't pass.
export function checkLoginCode(errorCode: string) {
  if (/captcha/i.test(errorCode)) {
    throw new ConnectionError("blocked", failures.securityCheck, {
      detail: errorCode,
    });
  }
  if (errorCode === "LGON013") return;
  if (errorCode === "LGON001") {
    throw new ConnectionError("credentials", failures.loginRejected, {
      detail: errorCode,
    });
  }
  if (errorCode === "LGON005") actionRequiredAtBank();
  throw new ConnectionError("unavailable", failures.unexpectedReply, {
    detail: "sign-in " + errorCode,
  });
}

// The cards listed in the dashboard's embedded state. Unreadable state is an unexpected page.
export function dashboardCards(html: string) {
  let state: unknown;
  try {
    state = initialState(html);
  } catch {
    unexpectedPage();
  }
  const products = Object.values(
    parse(discovery, state).modules["axp-myca-root"].resources.memberProductsV2
      .items,
  );
  const [product, ...others] = products;
  if (!product || others.length) {
    incomplete("Ambiguous Amex account discovery");
  }
  const cards = product.accounts;
  if (new Set(cards.map((card) => card.account_token)).size !== cards.length) {
    incomplete("Repeated Amex account token");
  }
  return cards;
}

// The page embeds its state as a JSON string of Transit data. Decode it; never run the script.
function initialState(html: string): unknown {
  const unreadable = () => new Error("Unreadable Amex dashboard state");
  const scripts = [
    ...html.matchAll(
      /<script\b[^>]*\bid=["']initial-state["'][^>]*>([\s\S]*?)<\/script>/g,
    ),
  ];
  const body = scripts.length === 1 ? scripts[0]?.[1] : undefined;
  const assignments =
    body === undefined
      ? []
      : [
          ...body.matchAll(
            /window\.__INITIAL_STATE__\s*=\s*("(?:[^"\\]|\\.)*")\s*;/g,
          ),
        ];
  const literal = assignments.length === 1 ? assignments[0]?.[1] : undefined;
  if (literal === undefined) throw unreadable();
  const encoded: unknown = JSON.parse(literal);
  if (typeof encoded !== "string") throw unreadable();

  // Transit maps arrive as flat [key, value, key, value, ...] arrays.
  const pairs = (value: unknown) => {
    if (!Array.isArray(value) || value.length % 2) throw unreadable();
    const result: Record<string, unknown> = Object.create(null);
    for (let index = 0; index < value.length; index += 2) {
      const key: unknown = value[index];
      if (typeof key !== "string" || Object.hasOwn(result, key)) {
        throw unreadable();
      }
      result[key] = value[index + 1];
    }
    return result;
  };
  return transit
    .reader("json", {
      handlers: { iM: pairs, iL: (value) => value },
      mapBuilder: {
        init: () => Object.create(null),
        add: (map, key, value) => {
          if (typeof key !== "string" || Object.hasOwn(map, key)) {
            throw unreadable();
          }
          map[key] = value;
          return map;
        },
        finalize: (map) => map,
      },
    })
    .read(encoded);
}

// One card's activity pages, as its account in the sync result.
export function cardActivity(
  { id, account: card }: { id: string; account: AmexCard },
  pages: AmexPage[],
  { start, end }: PostedWindow,
) {
  const [first] = pages;
  if (!first) incomplete("Missing Amex activity");
  const total = first.activityData.totalTransactionCount;
  const pageRows = pages.map((page) =>
    page.activityData.data.flatMap((group) => group.transactions),
  );
  const rows = pageRows.flat();
  if (
    rows.length !== total ||
    new Set(rows.map((row) => row.identifier)).size !== rows.length
  ) {
    incomplete("Incomplete Amex activity");
  }
  for (const [index, page] of pages.entries()) {
    const { member, activityData } = page;
    const checks = {
      // The account key is the card's identity. Its token is not: the activity reply
      // carries a different token for the same card.
      accountKey: member.accountKey === card.account_key,
      startDate: member.startDateForSearch <= start,
      offset: activityData.pagination.offset === index * pageSize + 1,
      total: activityData.totalTransactionCount === total,
      rows:
        pageRows[index]?.length === Math.min(pageSize, total - index * pageSize),
    };
    const failed = Object.entries(checks).filter(([, ok]) => !ok);
    if (failed.length) {
      // Names the checks that failed, never their values.
      incomplete(
        `Unexpected Amex activity window or identity (page ${index + 1}: ` +
          failed.map(([name]) => name).join(", ") +
          ")",
      );
    }
  }
  const transactions = rows.map((row) => {
    const amount = milliunits(row.transactionAmount.amount, 2);
    // Credits are negative amounts and debits are positive ones.
    if (row.type === "CREDIT" ? amount > 0 : amount < 0) {
      incomplete("Amex amount sign does not match its type");
    }
    if (row.chargeDate < start || row.chargeDate > end || row.postDate > end) {
      incomplete("Unexpected Amex posted transaction");
    }
    return {
      importId: hashedImportId("AMX", id, row.identifier),
      date: row.chargeDate,
      amountMilliunits: -amount,
      description: row.displayDescription,
    };
  });
  return { id, transactions };
}
