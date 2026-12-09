// Rogers Bank: signs in on selfserve.rogersbank.com and reads the card's last 10 days of posted activity.
import { failures } from "../../shared/messages.ts";
import type { Page, Response, Route } from "playwright-core";
import { halifaxWindow } from "../../shared/dates.ts";
import type { TransactionsSyncResult } from "../../shared/sync-result.ts";
import { occurrenceImportId, parse } from "../Bank.ts";
import { BrowserBank, captchaChallenge, type Endpoint } from "../BrowserBank.ts";
import {
  checkStatus,
  ConnectionError,
  incomplete,
} from "../connection-errors.ts";
import { milliunits } from "../money.ts";
import type { z } from "zod";
import {
  activityResponse,
  authBody,
  codeCheckedBody,
  codeSentBody,
  detailResponse,
  isoDate,
} from "./schemas.ts";

const site = "https://selfserve.rogersbank.com";
// The sign-in reply's status when the login was accepted but a code is needed.
const twoFactorRequired = 412;
const api = "https://selfserve.apis.rogersbank.com";

// The signed-in page loads these two itself; either one proves the session is open.
const accountPath =
  /^\/corebank\/v1\/account\/(\d+)\/customer\/(\d+)\/(detail|transactions)$/;

export class RogersBank extends BrowserBank {
  protected readonly bank = "rogers-bank";
  protected readonly home = site + "/home";

  // HTTP 401 is also used for reCAPTCHA, so password rejection is never inferred from status alone.
  protected override readonly authErrors = {
    ERR_401_RECAPTCHA_LOW_SCORE: browserCheckDeclined(),
    ERR_401_RECAPTCHA_VAL_ERROR: browserCheckDeclined(),
    ERR_401_ACCOUNT_LOCKED: actionRequiredAtBank(),
    COORP_401_USER_ERROR: actionRequiredAtBank(),
  };

  protected isTrusted(url: URL) {
    return url.origin === site;
  }

  protected endpointOf(response: Response): Endpoint | undefined {
    if (isSignIn(response)) return "sign-in";
    if (isCodeSent(response) || isCodeChecked(response)) return "verification";
    if (isAccountData(response)) return "account-summary";
  }

  protected override async prepareTab() {
    await useMobileChannel(this.page);
  }

  // Returns the first account data response, signing in and verifying a code when needed.
  protected async login() {
    this.failOnSight(
      this.page.locator(captchaChallenge),
      new ConnectionError("blocked", failures.securityCheck),
    );
    const login = loginForm(this.page);
    const methods = methodForm(this.page);
    const code = codeForm(this.page);

    let screen = await this.waitForScreen(
      { login, methods, code },
      { summary: isAccountData },
    );
    if (screen === "login") {
      const since = await this.signIn();
      screen = await this.waitForScreen(
        { methods, code },
        { summary: isAccountData, since },
      );
    }
    if (screen === "methods" || screen === "code") {
      const method =
        screen === "methods" ? await this.chooseMethod() : "Bank verification";
      const since = await this.enterCode(method);
      return this.waitForResponse(isAccountData, { since });
    }
    return screen;
  }

  private async signIn() {
    const form = loginForm(this.page);
    const { username, password } = this.credentials();
    this.stage("username");
    await form.locator(usernameInput).first().fill(username, { signal: this.signal });
    const passwordField = this.page.locator(passwordInput).filter({ visible: true }).first();
    if ((await passwordField.count()) === 0) {
      await form
        .getByRole("button", { name: /^Continue$/i })
        .click({ signal: this.signal });
      await passwordField.waitFor({ signal: this.signal });
    }
    this.stage("password");
    await passwordField.fill(password, { signal: this.signal });
    this.stage("submit");
    const since = this.mark();
    await this.page
      .getByRole("button", { name: /^Sign in$/i })
      .first()
      .click({ signal: this.signal });
    this.stage("authentication");
    const reply = await this.waitForResponse(isSignIn, { since });
    // 412 means Rogers wants a verification code for this browser; its dialog comes next.
    if (reply.status() !== twoFactorRequired) await this.checkSignIn(reply);
    return since;
  }

  private async chooseMethod() {
    this.stage("methods");
    const form = methodForm(this.page);
    const radios = {
      Email: form.getByRole("radio", { name: /@/ }),
      "Text message": form.getByRole("radio", { name: /^\+/ }),
    };
    const offered: (keyof typeof radios)[] = [];
    if (await radios.Email.count()) offered.push("Email");
    if (await radios["Text message"].count()) offered.push("Text message");
    const method = await this.chooseMfaMethod(offered);
    await radios[method].check({ signal: this.signal });
    this.stage("delivery");
    const since = this.mark();
    await form
      .getByRole("button", { name: "Send code", exact: true })
      .click({ signal: this.signal });
    await this.checkCodeSent(await this.waitForResponse(isCodeSent, { since }));
    return method;
  }

  private async enterCode(method: string) {
    this.stage("code");
    const form = codeForm(this.page);
    await form.waitFor({ signal: this.signal });
    const code = await this.askMfaCode(method, 8);
    await form
      .locator("#verificationCode")
      .fill(code, { signal: this.signal });
    this.stage("verification");
    const since = this.mark();
    await form
      .getByRole("button", { name: "Continue", exact: true })
      .click({ signal: this.signal });
    await this.checkCodeChecked(
      await this.waitForResponse(isCodeChecked, { since }),
    );
    return since;
  }

  // Sign-in replies carry their own status and error code, even with HTTP 200.
  private async checkSignIn(response: Response) {
    if (response.status() !== 200) await this.refused(response);
    const body = await replyBody(response, authBody);
    if (body.status === 200) return;
    if (
      "authenticateResponse" in body &&
      body.authenticateResponse?.authenticated &&
      !body.authenticateResponse.errorFound
    ) {
      return;
    }
    this.checkAuth(body.errorCode);
    throw new ConnectionError("unavailable", failures.unexpectedReply, {
      detail: "sign-in status " + body.status,
    });
  }

  private async checkCodeSent(response: Response) {
    if (response.status() !== 200) await this.refused(response);
    const { success } = await replyBody(response, codeSentBody);
    if (!success) {
      throw new ConnectionError("unavailable", failures.codeNotSent);
    }
  }

  private async checkCodeChecked(response: Response) {
    if (response.status() !== 200) await this.refused(response);
    const { validateCodeResponse: result } = await replyBody(
      response,
      codeCheckedBody,
    );
    if (!result.authenticated || result.errorFound) {
      throw new ConnectionError("unavailable", failures.codeRejected);
    }
  }

  // A refused reply's own error code says why (reCAPTCHA, a lock). It names the error, never the account.
  private async refused(response: Response): Promise<never> {
    const http = response.status();
    const body = authBody.safeParse(await response.json().catch(() => null));
    console.error(
      JSON.stringify({
        event: "rogers_reply_refused",
        http,
        status: body.data?.status ?? null,
        errorCode: body.data?.errorCode ?? null,
      }),
    );
    // HTTP 401 is also used for reCAPTCHA, so 400 and 401 are judged by the error code.
    if (http !== 400 && http !== 401) {
      checkStatus(http, response.headers()["retry-after"]);
    }
    this.checkAuth(body.data?.errorCode);
    throw new ConnectionError("unavailable", failures.bankError, {
      detail: "HTTP " + http,
    });
  }

  protected async readAccounts(summary: Response) {
    const [, accountNumber, customerId] =
      accountPath.exec(new URL(summary.url()).pathname) ?? incomplete();
    // The address names the one linked account; once it matches, the bank has connected.
    this.matchAccounts([accountNumber ?? ""], (n) => n);
    this.connected();
    this.stage("history");
    const base = `${api}/corebank/v1/account/${accountNumber}/customer/${customerId}`;

    const detail = await this.readJson(
      await this.get(summary, new URL(base + "/detail")),
      { lossless: ["value"] },
    );
    const [account] = this.matchAccounts([accountNumberIn(detail)], (n) => n);

    const { fromDate, toDate } = halifaxWindow(10);
    const activity = await this.fetchActivity(summary, base, fromDate, toDate);
    return buildSyncResult(account!.id, activity);
  }

  private async fetchActivity(
    summary: Response,
    base: string,
    fromDate: string,
    toDate: string,
  ) {
    const fetchPage = async (offset: number) => {
      const query = new URLSearchParams({
        limit: "0",
        offset: String(offset),
        fromDate,
        toDate,
      });
      const raw = await this.readJson(
        await this.get(summary, new URL(base + "/transactions?" + query)),
        { lossless: ["value"] },
      );
      return parse(activityResponse, raw).activitySummary;
    };

    const first = await fetchPage(1);
    const { totalCount } = first;
    if (totalCount >= 1000) {
      incomplete(`Rogers activity totalCount ${totalCount} >= 1000`);
    }
    const activities = [...first.activities];
    let pageMode = false;
    let page = 2;
    for (let requests = 1; activities.length < totalCount && requests < 20; requests++) {
      let next = await fetchPage(pageMode ? page : 1 + activities.length);
      if (!pageMode && next.activities.length === 0) {
        pageMode = true;
        next = await fetchPage(page);
      }
      if (next.activities.length === 0) break;
      activities.push(...next.activities);
      if (pageMode) page++;
    }
    return {
      activitySummary: { totalCount, hasError: false as const, activities },
    };
  }
}

function isPost(response: Response, path: string) {
  return (
    response.request().method() === "POST" && response.url() === api + path
  );
}
function isSignIn(response: Response) {
  return isPost(response, "/v1/authenticate/user/");
}
function isCodeSent(response: Response) {
  return isPost(response, "/v1/authenticate/generatecodefordevice/");
}
function isCodeChecked(response: Response) {
  return isPost(response, "/v1/authenticate/validatepasscode/");
}
function isAccountData(response: Response) {
  const url = new URL(response.url());
  return (
    response.request().method() === "GET" &&
    url.origin === api &&
    accountPath.test(url.pathname)
  );
}

const usernameInput =
  '#Username, input[aria-label="Username"], input[formcontrolname="username"], input[name="username"]';
const passwordInput = '#Password, input[type="password"]';

function loginForm(page: Page) {
  return page
    .locator("form")
    .filter({ has: page.locator(usernameInput) })
    .filter({ visible: true });
}
function methodForm(page: Page) {
  return page
    .getByRole("dialog")
    .locator('form[aria-labelledby="contact-methods"]')
    .filter({ visible: true });
}
function codeForm(page: Page) {
  return page
    .getByRole("dialog")
    .locator("form")
    .filter({ has: page.locator("#verificationCode") })
    .filter({ visible: true });
}

function browserCheckDeclined() {
  return new ConnectionError("blocked", failures.securityCheck, {
    detail: "reCAPTCHA declined",
  });
}
function actionRequiredAtBank() {
  return new ConnectionError("blocked", failures.actionAtBank);
}

const pagesOnMobileChannel = new WeakSet<Page>();

// Rogers' mobile channel (201) skips reCAPTCHA, so present the web page as that channel.
async function useMobileChannel(page: Page) {
  if (pagesOnMobileChannel.has(page)) return;
  pagesOnMobileChannel.add(page);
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

// The card's account number in a /detail response.
export function accountNumberIn(detail: unknown) {
  return parse(detailResponse, detail).accountDetail.accountId;
}

// Posted activity from a /transactions response, as the sync result for one card.
export function buildSyncResult(id: string, activity: unknown) {
  const { activities, totalCount } = parse(
    activityResponse,
    activity,
  ).activitySummary;
  // Every row must be here: as many as Rogers counted, and fewer than 1000.
  if (totalCount !== activities.length || totalCount >= 1000) {
    incomplete(
      `Rogers activity count ${activities.length} !== totalCount ${totalCount}`,
    );
  }

  const occurrences = new Map<string, number>();
  const transactions = [];
  for (const row of activities) {
    if (!("merchant" in row)) continue; // pending
    const amountMilliunits = -milliunits(row.amount.value);
    // Rogers dates a refund by when it posted, and a purchase by when it was made.
    const date = parse(
      isoDate,
      amountMilliunits > 0 ? row.postedDate : row.date,
    );
    transactions.push({
      importId: occurrenceImportId(occurrences, amountMilliunits, date),
      date,
      amountMilliunits,
      description: row.merchant.name,
    });
  }
  return {
    kind: "posted",
    accounts: [{ id, transactions }],
  } satisfies TransactionsSyncResult;
}

// A reply's body, checked against its schema. A mismatch reports only the body's shape.
async function replyBody<T>(response: Response, schema: z.ZodType<T>) {
  const body = await response.json().catch(() => null);
  const reply = schema.safeParse(body);
  return reply.success
    ? reply.data
    : incomplete("Unexpected Rogers reply: " + shapeOf(body));
}

// A reply's keys and value types, without its values, for the failure log.
function shapeOf(value: unknown): string {
  if (Array.isArray(value)) return "[" + (value.length ? shapeOf(value[0]) : "") + "]";
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .map(([key, item]) => key + ":" + shapeOf(item))
        .join(",") +
      "}"
    );
  }
  return value === null ? "null" : typeof value;
}
