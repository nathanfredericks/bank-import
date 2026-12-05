// NBDB (National Bank Direct Brokerage): signs in on client.bnc.ca and reads each account's Canadian-dollar total.
import type { Locator, Page, Request, Response } from "playwright";
import type { BalancesSyncResult } from "../../shared/sync-result.ts";
import { parse } from "../Bank.ts";
import { BrowserBank, type Endpoint } from "../BrowserBank.ts";
import { ConnectionError } from "../connection-errors.ts";
import { oktaResult, portfolioSummary } from "./schemas.ts";

const site = "https://client.bnc.ca";
const auth = "https://api.bnc.ca/bnc/prod-okta/sso/api/v1/authn";
const wealth = "https://iiroc.investments.apis.bnc.ca/orion-api/v1/1";

const passwordInput =
  'input#password-hidden[formcontrolname="password"][type="password"]';
const codeInput = 'input#validation-code[data-test="validation-code-input"]';

export class NBDB extends BrowserBank {
  protected readonly bank = "nbdb";
  protected readonly home = site + "/nbdb/home";

  // Okta error codes in a sign-in reply.
  protected readonly signInErrors = {
    E0000004: new ConnectionError(
      "credentials",
      "NBDB did not accept the saved username or password.",
    ),
  };
  // Okta error codes in a verification reply.
  protected readonly verificationErrors = {
    E0000068: new ConnectionError(
      "unavailable",
      "NBDB verification failed: rejected the code.",
    ),
  };

  protected isTrusted(url: URL) {
    return (
      url.protocol === "https:" && /(^|\.)bnc\.ca$/.test(url.hostname) && !url.port
    );
  }

  protected endpointOf(response: Response): Endpoint | undefined {
    if (isSignIn(response)) return "sign-in";
    if (isVerification(response)) return "verification";
    if (isWealthSession(response)) return "session";
    if (isSummary(response)) return "account-summary";
  }

  // Okta answers a bad login or code with an error code, which signIn() and enterCode() read.
  protected override classifiesOwnReply(endpoint: Endpoint) {
    return endpoint === "sign-in" || endpoint === "verification";
  }

  // The bank cancels its first summary request while it opens the session, so only
  // sign-in, verification and the wealth session count.
  protected override failsOnRequestFailure(request: Request) {
    return (
      isPostTo(request, auth) ||
      isPostTo(request, wealth + "/users/session") ||
      isVerificationRequest(request)
    );
  }

  // NBDB leaving its own sites is treated as the bank being unavailable.
  protected override leftSite() {
    return new ConnectionError(
      "unavailable",
      "NBDB left the expected sign-in or portfolio site.",
    );
  }

  // NBDB asks about optional tracking at any time; Playwright refuses it whenever it covers an action.
  protected override async prepareTab() {
    await this.page.addLocatorHandler(privacyDialog(this.page), (dialog) =>
      this.declineTracking(dialog),
    );
  }

  protected override async cleanUpTab() {
    await this.page.removeLocatorHandler(privacyDialog(this.page));
  }

  private async declineTracking(dialog: Locator) {
    try {
      await dialog
        .getByRole("button", { name: "Refuse all", exact: true })
        .click({ signal: this.signal });
      await dialog.waitFor({ state: "hidden", signal: this.signal });
    } catch {
      // A handler cannot throw into the sync, so fail it if the dialog is still up.
      this.failOnSight(
        dialog,
        new ConnectionError("unavailable", "NBDB could not decline optional tracking."),
      );
    }
  }

  // A kept tab still holds the bank's session in page memory, so it is refreshed, not reloaded.
  protected override async openHome() {
    const refresh = refreshControl(this.page);
    if (this.page.url() !== this.home || !(await refresh.count())) {
      return super.openHome();
    }
    // Dispatching the click refreshes without dismissing a covering message.
    if (await postMessageOverlay(this.page)) {
      await refresh.dispatchEvent("click", {}, { signal: this.signal });
    } else {
      await refresh.click({ signal: this.signal });
    }
  }

  // Returns the portfolio summary, signing in and verifying a code when needed.
  protected async login() {
    this.failOnSight(
      this.page.locator("app-validation-code-expiry-dialog"),
      new ConnectionError("expired", "NBDB says the verification code expired."),
    );
    this.failOnSight(
      this.page.locator("app-account-locked, app-temp-iam-password-component"),
      new ConnectionError(
        "blocked",
        "NBDB requires owner action before sign-in can continue.",
      ),
    );
    const login = passwordField(this.page);
    const methods = methodChoice(this.page);
    const code = codeField(this.page);

    let screen = await this.waitForScreen(
      { login, methods, code },
      { summary: isSummary },
    ).catch((error: unknown) => {
      // A rejected saved session falls through to the sign-in form; it is fatal only if none appears.
      if (this.recorded(isRejectedSession)) {
        throw new ConnectionError("expired", "NBDB could not restore this session.");
      }
      throw error;
    });
    if (screen === "login") {
      const since = await this.signIn();
      screen = await this.waitForScreen(
        { methods, code },
        { summary: isPortfolioReply, since },
      );
    }
    let method = "Bank verification";
    if (screen === "methods") {
      method = await this.chooseMethod();
      screen = "code";
    }
    if (screen === "code") return this.enterCode(method);
    return screen;
  }

  private async signIn() {
    const { username, password } = this.credentials();
    const what = "sign-in form";
    await this.expectControl(signInScreen(this.page), what);
    const form = await this.expectControl(signInForm(this.page), what);
    const passwordField = await this.expectControl(
      form.locator(passwordInput),
      what,
      { editable: true },
    );
    // The button may stay disabled until the form is filled, so it only has to be there.
    const submit = form.getByRole("button", { name: "Sign in", exact: true });
    if ((await submit.count()) !== 1) {
      throw new ConnectionError("blocked", "NBDB changed its " + what + ".");
    }
    this.stage("username");
    const userId = form
      .locator('input#username[formcontrolname="username"]')
      .filter({ visible: true });
    if (await userId.count()) {
      await this.expectControl(userId, "User ID field", { editable: true });
      await userId.fill(username, { signal: this.signal });
      if ((await userId.inputValue()) !== username) {
        throw new ConnectionError(
          "blocked",
          "NBDB could not retain the expected User ID.",
        );
      }
    } else {
      // NBDB remembers the User ID; sign in only if it is the saved one.
      const remembered = signInScreen(this.page)
        .locator("app-remember-me app-user-card #remember-me-username")
        .filter({ visible: true });
      if (
        (await remembered.count()) !== 1 ||
        (await remembered.innerText()).trim() !== username
      ) {
        throw new ConnectionError(
          "blocked",
          "The remembered NBDB identity could not be matched to your saved User ID.",
        );
      }
    }
    this.stage("password");
    await passwordField.fill(password, { signal: this.signal });
    this.stage("submit");
    const since = this.mark();
    await submit.click({ signal: this.signal });
    this.stage("authentication");
    const reply = await oktaReply(
      await this.waitForResponse(isSignIn, { since }),
      "sign-in",
    );
    if ("errorCode" in reply) {
      this.checkAuth(reply.errorCode, this.signInErrors);
      throw new ConnectionError(
        "unavailable",
        `NBDB sign-in failed with ${reply.errorCode}.`,
      );
    }
    if (reply.status !== "MFA_REQUIRED" && reply.status !== "SUCCESS") {
      throw new ConnectionError(
        "unavailable",
        `NBDB sign-in returned status ${reply.status}.`,
      );
    }
    return since;
  }

  private async chooseMethod() {
    this.stage("methods");
    const choice = methodChoice(this.page);
    const options = {
      Email: choice
        .locator('[data-test="choose-factor-type-email"]')
        .filter({ visible: true }),
      Text: choice
        .locator('[data-test="choose-factor-type-sms"]')
        .filter({ visible: true }),
    };
    const offered: (keyof typeof options)[] = [];
    if (await this.isUsable(options.Email)) offered.push("Email");
    if (await this.isUsable(options.Text)) offered.push("Text");
    const method = await this.chooseMfaMethod(offered);
    this.stage("delivery");
    await options[method].click({ signal: this.signal });
    return method;
  }

  private async enterCode(method: string) {
    this.stage("code");
    const form = codeForm(this.page);
    const field = form.locator(codeInput + '[type="text"]').filter({ visible: true });
    await field.waitFor({ signal: this.signal });
    const what = "verification code form";
    await this.expectControl(
      this.page.locator("app-validation-code").filter({ visible: true }),
      what,
    );
    await this.expectControl(form, what);
    await this.expectControl(field, what, { editable: true });
    // Like the sign-in button, this one may stay disabled until a code is entered.
    const submit = form.locator(
      'button[data-test="validation-code-submit-button"][type="submit"]',
    );
    if ((await submit.count()) !== 1) {
      throw new ConnectionError("blocked", "NBDB changed its " + what + ".");
    }
    const code = await this.askMfaCode(method, await codeLength(field));
    await field.fill(code, { signal: this.signal });
    if ((await field.inputValue()) !== code) {
      throw new ConnectionError(
        "unavailable",
        "NBDB could not retain the complete verification code.",
      );
    }
    this.stage("verification");
    const since = this.mark();
    await submit.click({ signal: this.signal });
    const verified = await this.waitForResponse(isVerification, { since });
    if (verified.status() >= 400) {
      const reply = await oktaReply(verified, "verification");
      if ("status" in reply) {
        throw new ConnectionError(
          "unavailable",
          `NBDB verification returned status ${reply.status}.`,
        );
      }
      this.checkAuth(reply.errorCode, this.verificationErrors);
      throw new ConnectionError(
        "unavailable",
        `NBDB verification failed: ${reply.errorCode}.`,
      );
    }
    return this.waitForResponse(isPortfolioReply, { since });
  }

  protected async readAccounts(summary: Response) {
    const found = portfolioAccounts(await this.readJson(summary));
    const result = buildSyncResult(
      this.matchAccounts(found, (account) => account.acctNo),
    );
    this.connected();
    return result;
  }

  // NBDB's wealth bearer lives in the page's memory. Keeping the signed-in tab open leaves
  // the bank's own renewal and expiry behavior authoritative.
  protected override async keepTab(signal: AbortSignal) {
    const page = this.page;
    if (
      URL.parse(page.url())?.origin !== site ||
      page.context().pages().length !== 1
    ) {
      throw new Error("NBDB did not retain one trusted bank tab");
    }
    const refresh = refreshControl(page);
    if ((await refresh.count()) !== 1) {
      throw new Error("NBDB did not retain one portfolio refresh control");
    }
    if (!(await postMessageOverlay(page))) {
      await refresh.click({ trial: true, timeout: 15_000, signal });
    }
    signal.throwIfAborted();
    if (page.isClosed()) throw new Error("NBDB bank tab closed");
  }
}

function endpoint(request: Request) {
  const url = new URL(request.url());
  return url.origin + url.pathname;
}
function isPostTo(request: Request, address: string) {
  return request.method() === "POST" && endpoint(request) === address;
}
function isVerificationRequest(request: Request) {
  const url = endpoint(request);
  return (
    request.method() === "POST" &&
    url.startsWith(auth + "/factors/") &&
    url.endsWith("/verify")
  );
}
function isSignIn(response: Response) {
  return isPostTo(response.request(), auth);
}
function isVerification(response: Response) {
  return isVerificationRequest(response.request());
}
function isWealthSession(response: Response) {
  return isPostTo(response.request(), wealth + "/users/session");
}
function isSummary(response: Response) {
  const request = response.request();
  return (
    request.method() === "GET" &&
    endpoint(request) === wealth + "/portfolios/summary"
  );
}
// Before sign-in, the bank refusing the saved session only means the sign-in form will follow.
function isRejectedSession(response: Response) {
  return isWealthSession(response) && response.status() === 401;
}
// After sign-in, a failed wealth session ends the wait too, so its status fails the sync.
function isPortfolioReply(response: Response) {
  return (
    isSummary(response) ||
    (isWealthSession(response) && response.status() >= 400)
  );
}

// Okta replies to sign-in and verification with either an error code or a status.
async function oktaReply(response: Response, step: string) {
  const result = oktaResult.safeParse(await response.json().catch(() => undefined));
  if (!result.success) {
    throw new ConnectionError(
      "unavailable",
      `NBDB ${step} returned an unexpected response (HTTP ${response.status()}).`,
    );
  }
  return result.data;
}

function privacyDialog(page: Page) {
  return page.getByRole("dialog").filter({
    has: page.getByRole("heading", {
      name: "Respecting your privacy",
      exact: true,
    }),
    visible: true,
  });
}

// Closing this message marks it read on the server, so a read-only import leaves it alone.
async function postMessageOverlay(page: Page) {
  const dialogs = page.getByRole("dialog").filter({ visible: true });
  return (
    (await dialogs.count()) === 1 &&
    (await dialogs
      .locator("app-post-message app-modal")
      .filter({ visible: true })
      .count()) === 1
  );
}

function refreshControl(page: Page) {
  return page
    .locator('app-refresh a[aria-label="Refresh"]')
    .filter({ visible: true });
}

function signInScreen(page: Page) {
  return page
    .locator("app-sign-in-marketing-mode, app-sign-in-standard-mode")
    .filter({ visible: true });
}
function signInForm(page: Page) {
  return signInScreen(page)
    .locator("form")
    .filter({ has: page.locator(passwordInput) })
    .filter({ visible: true });
}
function passwordField(page: Page) {
  return page
    .locator(
      `app-sign-in-marketing-mode ${passwordInput}, app-sign-in-standard-mode ${passwordInput}`,
    )
    .filter({ visible: true });
}
function methodChoice(page: Page) {
  return page
    .locator("app-validation-code-factor app-factor-choice")
    .filter({ visible: true });
}
function codeForm(page: Page) {
  return page
    .locator("app-validation-code")
    .filter({ visible: true })
    .locator("form")
    .filter({ has: page.locator(codeInput) })
    .filter({ visible: true });
}
function codeField(page: Page) {
  return codeForm(page)
    .locator(codeInput + '[type="text"]')
    .filter({ visible: true });
}

// The field's maxlength is the exact length of the code NBDB sends.
async function codeLength(field: Locator) {
  const length = codeLengthOf(await field.getAttribute("maxlength"));
  if (length === undefined) {
    throw new ConnectionError(
      "unavailable",
      "NBDB did not disclose a supported verification code length.",
    );
  }
  return length;
}

// A maxlength attribute as a code length: a whole number from 1 to 16, or undefined.
export function codeLengthOf(maxlength: string | null) {
  const length = Number(maxlength ?? "");
  return Number.isInteger(length) && length >= 1 && length <= 16
    ? length
    : undefined;
}

// The accounts listed in a portfolio summary response.
export function portfolioAccounts(summary: unknown) {
  const [portfolio] = parse(portfolioSummary, summary).data.portfolioSummaryList;
  return portfolio.accountSummaries;
}

type PortfolioAccount = ReturnType<typeof portfolioAccounts>[number];

// Each account's Canadian-dollar total, as the sync result. NBDB totals can carry more
// than three decimals, so they are rounded to the nearest milliunit.
export function buildSyncResult(
  accounts: { id: string; account: PortfolioAccount }[],
) {
  return {
    kind: "balances",
    accounts: accounts.map(({ id, account }) => ({
      id,
      balanceMilliunits: Math.round(
        account.accountSummaryEvalByCurrency.CAD.total * 1000,
      ),
    })),
  } satisfies BalancesSyncResult;
}
