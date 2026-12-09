// Tangerine: signs in on tangerine.ca and reads every linked account's posted activity since TANGERINE_START_DATE.
import { failures, prompts } from "../../shared/messages.ts";
import type { Locator, Page, Request, Response } from "playwright-core";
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
} from "../connection-errors.ts";
import { milliunits } from "../money.ts";
import { accountSummary, activityPage, signInFailure } from "./schemas.ts";

// Read on load, so a missing setting stops the sync container at startup.
const startDate = dateSetting("TANGERINE_START_DATE");
const site = "https://www.tangerine.ca";
const api = "https://secure.tangerine.ca";
const summaryPath = "/web/rest/pfm/v1/accounts";
const activityPath = "/web/rest/pfm/v1/transactions";
const authPrefix = "/web/wbff/wbff-auth-bff/v2/login/";
const authPaths = ["cif", "password", "otp/verify", "poll"].map(
  (path) => authPrefix + path,
);
const loginPage = site + "/app/#/login/login-id?locale=en_CA";
const approved = prompts.approvedOption;
// Amounts and ids arrive as JSON numbers; they are read as the bank wrote them.
const lossless = ["amount", "originalAmount", "id"];

type Screen = "login" | "password" | "code" | "approval";

type ActivityPage = z.infer<typeof activityPage>;
type Account = z.infer<typeof accountSummary>["accounts"][number];

export class Tangerine extends BrowserBank {
  protected readonly bank = "tangerine";
  protected readonly home = site + "/app/#/accounts?locale=en_CA";

  // Sign-in replies fail the sync once sign-in starts; earlier ones belong to a restoring session.
  private signingIn = false;
  // TANGERINE_START_DATE (inclusive) through today in Halifax.
  private readonly window = postedWindow("TANGERINE_START_DATE", startDate);
  private stopWatching = () => {};

  protected isTrusted(url: URL) {
    return (
      (url.origin === site || url.origin === api) &&
      !url.username &&
      !url.password
    );
  }

  protected endpointOf(response: Response): Endpoint | undefined {
    if (isSummary(response)) return "account-summary";
    if (isGet(response, activityPath)) return "activity";
    if (isSignInStep(response.request())) return "sign-in";
  }

  protected override async prepareTab() {
    const onResponse = (response: Response) => {
      if (this.signingIn && isSignInStep(response.request())) {
        void checkSignInReply(response).catch((error: unknown) =>
          this.stopWith(error),
        );
      }
    };
    this.page.on("response", onResponse);
    this.stopWatching = () => {
      this.page.off("response", onResponse);
    };
    // The cookie banner covers the bottom of the Timeframe list; Close keeps only the
    // required cookies.
    const banner = this.page
      .getByRole("region", { name: "Cookie banner", exact: true })
      .getByRole("dialog", { name: "Privacy", exact: true });
    this.closeOnSight(banner, (dialog) =>
      dialog
        .getByRole("button", { name: "Close", exact: true })
        .click({ signal: this.signal }),
    );
  }

  // Once sign-in starts, a sign-in, summary or activity request that gets no answer fails the sync.
  protected override failsOnRequestFailure(request: Request) {
    const { origin, pathname } = new URL(request.url());
    const watched = [summaryPath, activityPath, ...authPaths];
    return this.signingIn && origin === api && watched.includes(pathname);
  }

  protected override async cleanUpTab() {
    this.stopWatching();
  }

  // Returns the account summary response, signing in first when the saved session is gone.
  protected async login() {
    this.failOnSight(this.page.locator(captchaChallenge), securityCheck());
    let found = await this.nextScreen(["login"]);
    if (found === "login") {
      // Sign in from the login page itself, not from the form under the accounts route.
      await this.page.goto(loginPage, {
        waitUntil: "domcontentloaded",
        signal: this.signal,
      });
      found = await this.nextScreen(["login"], { restoreWait: 0 });
    }
    if (typeof found !== "string") return found;
    this.signingIn = true;
    return this.signIn();
  }

  // Waits for one of `allowed` or the account summary. Any other sign-in screen is blocked;
  // `previous` is ignored, because it stays up briefly after its form is submitted.
  private async nextScreen(
    allowed: Screen[],
    {
      previous,
      since = 0,
      restoreWait,
    }: { previous?: Screen; since?: number; restoreWait?: number } = {},
  ) {
    const screens = Object.fromEntries(
      Object.entries(signInScreens(this.page)).filter(
        ([name]) => name !== previous,
      ),
    ) as Record<Screen, Locator>;
    const found = await this.waitForScreen(screens, {
      summary: isSummary,
      since,
      restoreWait,
    });
    if (typeof found === "string" && !allowed.includes(found)) {
      actionRequiredAtBank();
    }
    return found;
  }

  private async signIn() {
    const page = this.page;
    const { username, password } = this.credentials();
    if (await visible(page.locator("#login-user-id-saved-ids")).count()) {
      actionRequiredAtBank();
    }

    this.stage("username");
    await visible(
      page.locator("tngx-login-user-id form #login-user-id-input"),
    ).fill(username, { signal: this.signal });
    let since = this.mark();
    await visible(
      page.locator("tngx-login-user-id #login-user-id-submit-button"),
    ).click({ signal: this.signal });
    const afterUsername = await this.nextScreen(["password"], {
      previous: "login",
      since,
      restoreWait: 0,
    });
    if (typeof afterUsername !== "string") return afterUsername;

    this.stage("password");
    await visible(
      page.locator("tngx-login-password form input[type=password]"),
    ).fill(password, { signal: this.signal });
    since = this.mark();
    await visible(
      page.locator("tngx-login-password #login-pin-submit-button"),
    ).click({ signal: this.signal });
    this.stage("authentication");
    const found = await this.nextScreen(["code", "approval"], {
      previous: "password",
      since,
      restoreWait: 0,
    });
    if (typeof found !== "string") return found;
    if (found === "approval") return this.awaitApproval(since);
    return this.enterCode();
  }

  private async awaitApproval(since: number) {
    this.stage("methods");
    await this.chooseMfaMethod([approved], prompts.approveInApp);
    this.progress("waitingForApproval");
    this.stage("verification");
    // The sync's own timer bounds the wait for the owner to approve.
    return this.waitForResponse(isSummary, { since, timeout: 0 });
  }

  private async enterCode() {
    const page = this.page;
    this.stage("code");
    // "Remember this device" lets later syncs from this profile skip the code. It is
    // ticked before the code is typed so the click does not blur the code field.
    const remember = visible(
      page.locator('tngx-login-otp input[type="checkbox"]'),
    );
    if ((await remember.count()) !== 1) actionRequiredAtBank();
    await remember.check({ signal: this.signal });
    const code = await this.askMfaCode("Text message", 6);
    await visible(page.locator("tngx-login-otp #login-otp-input")).fill(code, {
      signal: this.signal,
    });
    const since = this.mark();
    await visible(
      page.locator("tngx-login-otp #login-otp-submit-button"),
    ).click({ signal: this.signal });
    this.stage("verification");
    return this.waitForResponse(isSummary, { since });
  }

  protected async readAccounts(summary: Response) {
    this.signingIn = true;
    const accounts = this.matchAccounts(
      accountsIn(await this.readJson(summary, { lossless })),
      (account) => account.number,
    );
    this.connected();
    const pages = await this.readActivityPages(
      accounts.map(({ account }) => account.number),
    );
    return buildSyncResult(accounts, pages, this.window);
  }

  private async readActivityPages(numbers: string[]) {
    let since = await this.chooseAllDates();
    let latest = await this.activityPage(numbers, since, 0);
    const pages: [ActivityPage, ...ActivityPage[]] = [latest];
    let count = latest.transactions.length;
    while (count < pages[0].meta.totalCount) {
      if (!latest.transactions.length) incomplete();
      since = this.mark();
      await this.loadMoreActivity();
      latest = await this.activityPage(numbers, since, count);
      pages.push(latest);
      count += latest.transactions.length;
    }
    return pages;
  }

  // The activity request only fires when the date range changes, so an already-selected
  // All Dates range is reselected after a different one.
  private async chooseAllDates() {
    const page = this.page;
    const signal = this.signal;
    this.stage("history");
    await visible(page.locator("#menu_transactionsPage")).click({ signal });
    // The desktop page's Timeframe filter is a combobox over a listbox of ranges.
    const timeframe = visible(page.locator("#transactionFilters_dateSelect"));
    await timeframe.waitFor({ signal, timeout: 15_000 });
    const choose = async (name: string) => {
      await timeframe.click({ signal });
      await visible(
        page
          .getByRole("listbox", { name: "Timeframe", exact: true })
          .getByRole("option", { name, exact: true }),
      ).click({ signal });
    };
    if ((await timeframe.inputValue()).replace(/\s+/g, " ") === "All Dates") {
      await choose("Last 30 Days");
    }
    const since = this.mark();
    await choose("All Dates");
    return since;
  }

  // Scrolling the lazy loader into view makes the app request the next page.
  private async loadMoreActivity() {
    const loader = visible(this.page.locator("tngx-legacy-lazy-loader"));
    await loader.scrollIntoViewIfNeeded({ timeout: 10_000 });
    const box = await loader.boundingBox();
    if (!box) incomplete();
    await this.page.mouse.move(box.x + box.width / 2, Math.max(0, box.y));
    await this.page.mouse.wheel(0, 800);
  }

  private async activityPage(numbers: string[], since: number, skip: number) {
    const response = await this.waitForResponse(
      (candidate) => isActivityPage(candidate, numbers, this.window, skip),
      { since },
    );
    checkStatus(response.status(), response.headers()["retry-after"]);
    return parse(activityPage, await this.readJson(response, { lossless }));
  }
}

function visible(locator: Locator) {
  return locator.filter({ visible: true });
}

// Each sign-in screen is an Angular component; "login" is the user ID screen.
function signInScreens(page: Page): Record<Screen, Locator> {
  return {
    login: visible(page.locator("tngx-login-user-id")),
    password: visible(page.locator("tngx-login-password")),
    code: visible(page.locator("tngx-login-otp")),
    approval: visible(page.locator("tngx-login2-sv-component")),
  };
}

function isGet(response: Response, path: string) {
  const url = new URL(response.url());
  return (
    url.origin === api &&
    url.pathname === path &&
    response.request().method() === "GET"
  );
}
function isSummary(response: Response) {
  return (
    isGet(response, summaryPath) && new URL(response.url()).search === ""
  );
}
function isSignInStep(request: Request) {
  const url = new URL(request.url());
  return (
    url.origin === api &&
    request.method() === "POST" &&
    authPaths.includes(url.pathname)
  );
}
function isPasswordStep(request: Request) {
  const url = new URL(request.url());
  return (
    url.origin === api &&
    request.method() === "POST" &&
    url.pathname === authPrefix + "password"
  );
}

// The activity request for exactly these accounts, covering the window, from row `skip`.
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
    // The desktop page leaves skip out of the first page's request.
    (query.get("skip") ?? "0") === String(skip)
  );
}

async function checkSignInReply(response: Response) {
  const failure = signInFailure.safeParse(await response.json());
  const passwordStep = isPasswordStep(response.request());
  if (failure.success) {
    checkSignInCode(failure.data.errorCode, passwordStep);
  }
  checkStatus(
    response.status(),
    response.headers()["retry-after"],
    passwordStep,
  );
}

function securityCheck() {
  return new ConnectionError("blocked", failures.securityCheck);
}

// Throws the error a sign-in step's errorCode means. A bad login is only reported as
// such on the password step; captcha codes mean a browser check this importer can't pass.
export function checkSignInCode(errorCode: string, passwordStep: boolean): never {
  if (/captcha/i.test(errorCode)) throw securityCheck();
  if (passwordStep && errorCode === "INVALID_PERSONAL_CIF_OR_PASSWORD") {
    throw new ConnectionError("credentials", failures.loginRejected, {
      detail: errorCode,
    });
  }
  throw new ConnectionError("unavailable", failures.unexpectedReply, {
    detail: "sign-in " + errorCode,
  });
}

// The accounts in an account summary response.
export function accountsIn(summary: unknown) {
  return parse(accountSummary, summary).accounts;
}

// All activity pages, as the sync result for the matched accounts.
export function buildSyncResult(
  accounts: { id: string; account: Account }[],
  pages: [ActivityPage, ...ActivityPage[]],
  { start, end }: PostedWindow,
) {
  const total = pages[0].meta.totalCount;
  const rows = pages
    .flatMap((page) => page.transactions)
    .map((row) => ({
      ...row,
      date: row.posted_date.slice(0, 10),
      amount: milliunits(row.amount, 2),
      originalAmount: milliunits(row.originalAmount, 2),
    }));
  if (
    rows.length !== total ||
    pages.some((page) => page.meta.totalCount !== total)
  ) {
    incomplete("Incomplete Tangerine activity");
  }
  const identities = new Set(rows.map((row) => row.account_id + ":" + row.id));
  if (
    identities.size !== rows.length ||
    rows.some(
      (row) => !accounts.some(({ account }) => account.number === row.account_id),
    )
  ) {
    incomplete("Invalid Tangerine transaction identity");
  }
  checkSplits(rows);

  return {
    kind: "posted",
    accounts: accounts.map(({ id, account }) => ({
      id,
      transactions: rows
        .filter(
          (row) =>
            row.account_id === account.number &&
            row.is_split_child !== true &&
            row.date >= start &&
            row.date <= end,
        )
        .map((row) => {
          if (row.is_split_child === null && row.amount !== row.originalAmount) {
            incomplete("Unexpected Tangerine amount adjustment");
          }
          return {
            importId: hashedImportId("TNG", id, row.id),
            date: row.date,
            // A split parent is imported at what the bank posted; its children are skipped.
            amountMilliunits:
              row.is_split_child === false ? row.originalAmount : row.amount,
            description: row.description,
          };
        }),
    })),
  } satisfies TransactionsSyncResult;
}

type Row = {
  account_id: string;
  parent_transaction_id: string;
  is_split_child: boolean | null;
  date: string;
  amount: number;
  originalAmount: number;
};

// Split children add up to their parent's original amount, which is what the bank posted.
function checkSplits(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows.filter((row) => row.is_split_child !== null)) {
    if (!row.parent_transaction_id) incomplete("Incomplete Tangerine split");
    const key = row.account_id + "\n" + row.parent_transaction_id;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const [parent, ...others] = group.filter(
      (row) => row.is_split_child === false,
    );
    const total = group.reduce((sum, row) => sum + row.amount, 0);
    if (
      !parent ||
      others.length ||
      total !== parent.originalAmount ||
      group.some((row) => row.date !== parent.date)
    ) {
      incomplete("Incomplete Tangerine split");
    }
  }
}
