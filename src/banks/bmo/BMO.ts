// BMO: signs in on www1.bmo.com (text-message code when asked) and reads 90 days of activity per account.
import type { Page, Response } from "playwright";
import type { z } from "zod";
import { halifaxWindow } from "../../shared/dates.ts";
import type { TransactionsSyncResult } from "../../shared/sync-result.ts";
import { occurrenceImportId, parse } from "../Bank.ts";
import { BrowserBank, type Endpoint } from "../BrowserBank.ts";
import {
  checkStatus,
  ConnectionError,
  incomplete,
} from "../connection-errors.ts";
import { milliunits } from "../money.ts";
import {
  bankRequest,
  bankResponse,
  cardRequest,
  cardResponse,
  type product,
  signInResult,
  summary as summaryResponse,
} from "./schemas.ts";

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

const privacyNotice =
  "IMPORTANT: This code grants access to your accounts. It should always " +
  "be kept private. To proceed, you must confirm you will not provide this verification code " +
  "to anyone.";
const expiredCodeText = "Oops! This code expired. Please get a new code below.";

export class BMO extends BrowserBank {
  protected readonly bank = "bmo";
  protected readonly home = accountsAddress;
  private removeCookieHandler = async () => {};

  protected isTrusted(url: URL) {
    return url.origin === site;
  }

  protected endpointOf(response: Response): Endpoint | undefined {
    if (isAccountSummary(response)) return "account-summary";
    if (isCredential(response)) return "sign-in";
    if (isActivity(response, false) || isActivity(response, true)) {
      return "activity";
    }
  }

  // Closes the cookie banner once by confirming the default (minimal) choices.
  protected override async prepareTab() {
    const page = this.page;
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
    this.removeCookieHandler = () => page.removeLocatorHandler(banner);
  }

  protected override async cleanUpTab() {
    await this.removeCookieHandler();
  }

  // Returns the account summary, signing in and verifying a text-message code when asked.
  protected async login() {
    this.failOnSight(
      this.page.getByRole("heading", {
        name: "Your session has timed out",
        exact: true,
      }),
      new ConnectionError("expired", "BMO's sign-in session timed out."),
    );
    const switcher = this.page
      .getByRole("button", { name: "Use a different account", exact: true })
      .or(
        this.page.getByRole("link", {
          name: "Use a different account",
          exact: true,
        }),
      )
      .filter({ visible: true });

    const screen = await this.waitForScreen(
      { login: loginId(this.page).or(switcher), methods: otpMethods(this.page) },
      { summary: isAccountSummary },
    );
    if (screen !== "login") {
      this.stage("authentication");
      return screen === "methods" ? this.verifyBySms() : screen;
    }
    if (await switcher.count()) await switcher.click({ signal: this.signal });

    const since = await this.signIn();
    const reply = await this.waitForScreen(
      { methods: otpMethods(this.page) },
      { summary: isSignIn, since },
    );
    if (reply === "methods") return this.verifyBySms();
    if (isAccountSummary(reply)) return reply;

    // The credential reply says whether BMO wants a code.
    checkStatus(reply.status(), reply.headers()["retry-after"], true);
    const { mfaAction, isOTPSignIn } = parse(
      signInResult,
      await this.readJson(reply),
    ).VerifyCredentialRs.BodyRs;
    if (mfaAction === "C" && isOTPSignIn === "Y") return this.verifyBySms();
    if (mfaAction === "" || mfaAction === "A") {
      return this.waitForResponse(isAccountSummary, { since });
    }
    throw new ConnectionError(
      "unavailable",
      `BMO sign-in returned mfaAction "${mfaAction}" with isOTPSignIn "${isOTPSignIn}".`,
    );
  }

  // Fills the saved login with "Remember me" ticked and submits it.
  private async signIn() {
    const { username, password } = this.credentials();
    const login = loginId(this.page);
    await login.waitFor({ signal: this.signal, timeout: 5_000 });
    const form = this.page.locator("form").filter({ has: login });
    this.progress("Signing in to BMO.");
    this.stage("username");
    await login.fill(username, { signal: this.signal });
    await form
      .getByRole("checkbox", { name: "Remember me", exact: true })
      .check({ signal: this.signal });
    this.stage("password");
    await form
      .locator('input[type="password"]')
      .fill(password, { signal: this.signal });
    this.stage("submit");
    const since = this.mark();
    await form
      .getByRole("button", { name: "Sign in", exact: true })
      .click({ signal: this.signal });
    this.stage("authentication");
    return since;
  }

  // Sends a code by text message and enters it with "Trust this device" unticked.
  private async verifyBySms() {
    const signal = this.signal;
    const methods = otpMethods(this.page);
    await methods.waitFor({ signal });
    const method = await this.chooseMfaMethod(["Text message"]);
    this.stage("notice");
    await methods
      .getByRole("checkbox", { name: privacyNotice, exact: true })
      .check({ signal });
    await methods
      .getByRole("radio", { name: /^SMS text(?:\s|$)/ })
      .check({ signal });
    this.stage("delivery");
    await methods
      .getByRole("button", { name: "SEND CODE", exact: true })
      .click({ signal });
    this.progress("Waiting for BMO's code screen");

    const form = this.page
      .locator("app-enter-otp-code")
      .filter({ visible: true });
    const field = form.locator('input[name="login-otpCode-input"]');
    this.failOnSight(
      form.getByText(expiredCodeText, { exact: true }),
      new ConnectionError(
        "expired",
        "BMO's verification code expired. Start a new connection.",
      ),
    );
    this.stage("code");
    await field.waitFor({ signal });
    const code = await this.askMfaCode(method, 6);
    await field.fill(code, { signal });
    // The field keeps its invalid flag until a debounced input event clears it.
    await form
      .locator('input[name="login-otpCode-input"][aria-invalid="true"]')
      .waitFor({ state: "hidden", signal });
    await form
      .getByRole("checkbox", { name: "Trust this device", exact: true })
      .uncheck({ signal });

    this.stage("verification");
    const since = this.mark();
    const rejected = form
      .locator("fdc-inline-error")
      .getByText("Please enter a valid code.", { exact: true });
    const [result] = await Promise.all([
      this.waitForScreen(
        { rejected },
        { summary: isAccountSummary, since, timeout: 15_000 },
      ),
      form
        .getByRole("button", { name: "CONFIRM", exact: true })
        .click({ signal }),
    ]);
    if (result === "rejected") {
      throw new ConnectionError(
        "unavailable",
        "BMO rejected the verification code.",
      );
    }
    return result;
  }

  protected async readAccounts(summary: Response) {
    const products = summaryProducts(await this.readJson(summary));
    const accounts = this.matchAccounts(
      products,
      (product) => product.accountNumber,
      "subset",
    ).map(({ id, account }) => linkedAccount(id, account, products));
    if (this.page.url() !== accountsAddress) {
      await this.page.waitForURL(accountsAddress, {
        signal: this.signal,
        waitUntil: "commit",
        timeout: 15_000,
      });
    }
    this.connected();
    this.stage("history");
    this.progress("Reading BMO account activity.");

    const window = halifaxWindow(90);
    const result = [];
    for (const account of accounts) {
      const response = await this.openActivity(account);
      const rows = account.card
        ? await this.readCard(response, account, window)
        : await this.readBank(response, account, window);
      result.push({
        id: account.id,
        transactions: transactions(rows, window.fromDate, window.toDate),
      });
      const home = await this.page.goto(accountsAddress, {
        signal: this.signal,
        waitUntil: "domcontentloaded",
      });
      if (home) checkStatus(home.status(), home.headers()["retry-after"]);
    }
    return { kind: "posted", accounts: result } satisfies TransactionsSyncResult;
  }

  // Opens the account's page, which asks BMO for its own activity, and returns that response.
  private async openActivity(account: Account) {
    const signal = this.signal;
    const cards = this.page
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
    const since = this.mark();
    const [response] = await Promise.all([
      this.waitForResponse((r) => isActivity(r, account.card), {
        since,
        timeout: 15_000,
      }),
      cards.nth(index).getByRole("link").click({ signal, timeout: 15_000 }),
    ]);
    checkStatus(response.status(), response.headers()["retry-after"]);
    return response;
  }

  private async readBank(response: Response, account: Account, window: Window) {
    const request = await this.readJson(response.request().postData() ?? "");
    const { BodyRq } = parse(bankRequest, request).GetBankAccountDetailsRq;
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
    return bankRows(await this.readJson(response));
  }

  private async readCard(response: Response, account: Account, window: Window) {
    const request = parse(
      cardRequest,
      await this.readJson(response.request().postData() ?? ""),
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
    // The page sends card amounts as JSON numbers or strings; keep the digits as written.
    const rows = cardRows(
      await this.readJson(response, { lossless: ["amount"] }),
      account,
    );
    await this.requireNinetyDayFilter();
    return rows;
  }

  // The card page only shows what its date filter covers, so it must be on 90 days.
  private async requireNinetyDayFilter() {
    const options = { signal: this.signal, timeout: 10_000 };
    const dialog = this.page.getByRole("dialog", {
      name: "Filter transactions",
      exact: true,
    });
    await this.page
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
}

type Window = ReturnType<typeof halifaxWindow>;

function isAccountSummary(response: Response) {
  return (
    response.request().method() === "POST" && summaryUrls.has(response.url())
  );
}
function isCredential(response: Response) {
  return (
    response.request().method() === "POST" && response.url() === credentialUrl
  );
}
function isSignIn(response: Response) {
  return isAccountSummary(response) || isCredential(response);
}
function isActivity(response: Response, card: boolean) {
  const url = card ? cardUrl : bankUrl;
  return response.url() === url && response.request().method() === "POST";
}

function loginId(page: Page) {
  return page.getByRole("textbox", {
    name: "Card number or Login ID",
    exact: true,
  });
}
function otpMethods(page: Page) {
  return page.locator("app-select-otp-method").filter({ visible: true });
}

type Product = z.output<typeof product> & { accountIndex: number };

// Every product the summary lists. BMO's own page uses accountIndex, or else the
// product's index within its group.
export function summaryProducts(body: unknown): Product[] {
  const indexed = (products: z.output<typeof product>[] = []) =>
    products.map((candidate, index) => ({
      ...candidate,
      accountIndex: candidate.accountIndex ?? index,
    }));
  return parse(summaryResponse, body).categories.flatMap((category) => [
    ...indexed(category.products),
    ...(category.categories ?? []).flatMap((group) => indexed(group.products)),
  ]);
}

// A matched product as an account to open: it needs a name, a usable number, a
// supported type, and an accountIndex no other product of its type shares.
export function linkedAccount(id: string, match: Product, all: Product[]) {
  const name = match.productName?.trim();
  if (!name) incomplete();
  if (!/^[\d -]+$/.test(match.accountNumber)) incomplete();
  if (!["BANK_ACCOUNT", "CREDIT_CARD"].includes(match.accountType)) {
    incomplete();
  }
  if (
    all.some(
      (other) =>
        other !== match &&
        other.accountIndex === match.accountIndex &&
        other.accountType === match.accountType,
    )
  ) {
    incomplete();
  }
  const number = match.accountNumber.replace(/[ -]/g, "");
  if (number.length < 4) incomplete();
  return {
    id,
    name,
    number,
    lastFour: number.slice(-4),
    index: match.accountIndex,
    card: match.accountType === "CREDIT_CARD",
  };
}
export type Account = ReturnType<typeof linkedAccount>;

type Row = { date: string; amountMilliunits: number; description: string };

function oneLine(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

// Bank-account activity rows. BMO leaves interest rows blank with code IN; other
// blank rows are branch transactions.
export function bankRows(body: unknown): Row[] {
  const { bankAccountTransactions } = parse(bankResponse, body)
    .GetBankAccountDetailsRs.BodyRs;
  return bankAccountTransactions.map((row) => ({
    date: row.txnDate,
    amountMilliunits: milliunits(row.txnAmount),
    description:
      row.descr === "" && row.code === "IN"
        ? "Interest"
        : oneLine(row.descr?.trim() ? row.descr : "Branch transaction"),
  }));
}

// Credit-card activity rows. Credits are dated when they posted, charges when they were made.
export function cardRows(body: unknown, account: Account): Row[] {
  const { accountDetails, postedTransactions } = parse(cardResponse, body);
  const number = accountDetails.accountDetail.accountNumber.replace(/[ -]/g, "");
  if (number !== account.number) incomplete();
  return postedTransactions.transactions.map((row) => {
    if (row.amount.startsWith("-")) incomplete("BMO card amounts are unsigned");
    const description = oneLine(row.descr);
    if (!description) incomplete();
    const credit = row.txnIndicator === "CR";
    const amount = milliunits(row.amount);
    return {
      date: credit ? row.postDate : row.txnDate,
      amountMilliunits: credit ? amount : -amount,
      description,
    };
  });
}

// Rows in the window, newest first, numbered by amount and date in that order.
export function transactions(rows: Row[], from: string, to: string) {
  const counts = new Map<string, number>();
  return rows
    .filter((row) => row.date >= from && row.date <= to)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((row) => ({
      ...row,
      importId: occurrenceImportId(counts, row.amountMilliunits, row.date),
    }));
}
