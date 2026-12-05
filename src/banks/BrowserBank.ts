// Base class for banks read through their website: open the tab, login(), readAccounts(), keep the tab.
import { setTimeout as delay } from "node:timers/promises";
import type { Frame, Locator, Page, Request, Response } from "playwright";
import { bankLabels } from "../shared/banks.ts";
import type { SyncResult } from "../shared/sync-result.ts";
import { Bank } from "./Bank.ts";
import { openTab, parkOnBlankPage, type Tab } from "./browser.ts";
import {
  checkStatus,
  ConnectionError,
  incomplete,
} from "./connection-errors.ts";
import { parseLosslessJson } from "./money.ts";

// Which of the bank's own responses this is, for the failure log. Other responses are ignored.
export type Endpoint =
  | "sign-in"
  | "verification"
  | "session"
  | "account-summary"
  | "activity";

type Match = (response: Response) => boolean;

// A visible reCAPTCHA challenge frame (Google, Enterprise or recaptcha.net). The invisible
// anchor frame is on every page and is ignored.
export const captchaChallenge = 'iframe[src*="/recaptcha/"][src*="bframe"]';

// Each stage names what the bank could not do when a sync fails there.
const stages = {
  entry: "find the banking page",
  navigation: "open the banking page",
  discovery: "find the sign-in form or an authenticated account summary",
  username: "enter the saved username",
  password: "enter the saved password",
  submit: "submit the sign-in form",
  authentication: "confirm the sign-in request",
  methods: "identify the available verification methods",
  notice: "read the verification notice",
  delivery: "request the selected verification code",
  code: "find the verification code field",
  verification: "confirm the verification code",
  accounts: "read the account summary",
  history: "read account activity",
} as const;
type Stage = keyof typeof stages;

const progressText: Partial<Record<Stage, (bank: string) => string>> = {
  navigation: (bank) => "Opening " + bank,
  discovery: () => "Checking your saved connection",
  submit: () => "Submitting your saved login",
  authentication: (bank) => "Waiting for " + bank + " to confirm sign-in",
  methods: () => "Checking verification options",
  delivery: () => "Requesting your code",
  verification: (bank) => "Waiting for " + bank + " to verify the code",
  accounts: () => "Checking your linked accounts",
  history: () => "Reading account activity",
};

// Time a bank's app gets to restore a saved session before its login form is treated as real.
const sessionRestoreWait = 3_000;

const username = process.env.BANK_USERNAME;
const password = process.env.BANK_PASSWORD;

export abstract class BrowserBank extends Bank {
  // The page every sync starts from.
  protected abstract readonly home: string;
  // Bank error code → the error to report. checkAuth() looks codes up here.
  protected readonly authErrors: Record<string, ConnectionError> = {};
  protected page!: Page;

  // What the failure log reports; updated as the sync moves through the bank's pages.
  private currentStage: Stage = "entry";
  private documentStatus: number | null = null;
  private lastResponse: {
    endpoint: Endpoint;
    method: "GET" | "POST" | "other";
    status: number | null;
  } | null = null;

  // The bank's own responses seen during this sync, in order.
  private readonly responses: Response[] = [];
  private readonly requests = new WeakSet<Request>();
  // Aborted by the page guards (refusal, closed page, untrusted site).
  private readonly stopper = new AbortController();
  // Aborted when the sync ends, so failOnSight() watchers stop.
  private readonly finished = new AbortController();
  private readonly syncSignal = AbortSignal.any([
    this.flow.signal,
    this.stopper.signal,
  ]);

  // Whether the main page may be on this address. Anything else fails as blocked.
  protected abstract isTrusted(url: URL): boolean;
  // Which bank endpoint answered, or undefined for responses the sync does not use.
  protected abstract endpointOf(response: Response): Endpoint | undefined;
  // Signs in if needed (restoring a saved session when possible) and returns the
  // bank response that proves the session is open, usually the account summary.
  protected abstract login(): Promise<Response>;
  // Reads every expected account, starting from the response login() returned.
  // Calls connected() once the bank's accounts match the expected ones.
  protected abstract readAccounts(summary: Response): Promise<SyncResult>;

  // Whether the bank reads this endpoint's error replies itself (e.g. an Okta error code
  // in a 403), so a 403 from it does not stop the sync as blocked. NBDB overrides this.
  protected classifiesOwnReply(_endpoint: Endpoint) {
    return false;
  }

  // Whether a request that failed with no response (connection reset, aborted) stops the
  // sync as unavailable. Asked for each request the tab makes during the sync; off by default.
  protected failsOnRequestFailure(_request: Request) {
    return false;
  }

  // The error for the main page moving to an address isTrusted() rejects. A browser error
  // page (no network) is unavailable; another site is blocked. NBDB overrides this.
  protected leftSite(url: URL) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return new ConnectionError(
        "unavailable",
        bankLabels[this.bank] + " could not be reached.",
      );
    }
    return new ConnectionError(
      "blocked",
      "The bank opened an unrecognized sign-in page.",
    );
  }

  // Aborts when the sync is canceled, times out, or a page guard fails.
  protected override get signal() {
    return this.syncSignal;
  }

  async sync(): Promise<SyncResult> {
    const tab = await openTab(this.flow.signal);
    this.page = tab.page;
    try {
      const result = await this.signInAndRead();
      this.flow.signal.throwIfAborted();
      try {
        await this.keep(tab);
      } catch {
        this.flow.signal.throwIfAborted();
        // A complete sync result is more important than keeping the warm tab.
        console.error(
          JSON.stringify({ event: "bank_browser_park_failed", bank: this.bank }),
        );
      }
      return result;
    } catch (error) {
      // After the bank accepted the login, keep the signed-in tab for the next try.
      if (
        this.isConnected &&
        !this.flow.signal.aborted &&
        error instanceof ConnectionError &&
        (error.reason === "incomplete" || error.reason === "unavailable")
      ) {
        await this.keep(tab).catch(() => {});
      }
      throw error;
    } finally {
      await tab.release();
    }
  }

  // Leaves the tab ready for the next sync, or throws when it cannot be kept.
  // Runs after the sync, so it is given the sync's outer signal. NBDB overrides this.
  protected async keepTab(signal: AbortSignal) {
    await parkOnBlankPage(this.page, signal);
  }

  // Runs before the home page opens, e.g. to route requests or add locator handlers.
  protected async prepareTab() {}

  // Runs when the sync ends, success or not, to undo prepareTab().
  protected async cleanUpTab() {}

  private async keep(tab: Tab) {
    await this.keepTab(this.flow.signal);
    tab.keep();
  }

  private async signInAndRead() {
    this.flow.signal.throwIfAborted();
    const stopWatching = this.watchPage();
    try {
      await this.prepareTab();
      this.progress("Opening your bank in the saved browser.");
      this.stage("navigation");
      await this.openHome();
      this.stage("discovery");
      const result = await Promise.race([
        this.untilStopped(),
        this.loginThenReadAccounts(),
      ]);
      this.signal.throwIfAborted();
      return result;
    } catch (error) {
      throw this.failure(error);
    } finally {
      stopWatching();
      this.finished.abort();
      await this.cleanUpTab().catch(() => {});
    }
  }

  private async loginThenReadAccounts() {
    const summary = await this.login();
    this.stage("accounts");
    checkStatus(summary.status(), summary.headers()["retry-after"]);
    return this.readAccounts(summary);
  }

  // Opens the home page. NBDB overrides this to refresh a kept signed-in tab instead.
  protected async openHome() {
    const response = await this.page.goto(this.home, {
      waitUntil: "domcontentloaded",
      signal: this.signal,
      timeout: 45_000,
    });
    const url = new URL(this.page.url());
    if (!this.isTrusted(url)) throw this.leftSite(url);
    if (response) {
      this.documentStatus = httpStatus(response.status());
      checkStatus(response.status(), response.headers()["retry-after"]);
    }
  }

  private untilStopped() {
    return new Promise<never>((_, reject) => {
      this.signal.addEventListener("abort", () => reject(this.signal.reason), {
        once: true,
      });
    });
  }

  // Records the bank's responses and stops the sync on a refusal (403/429, or a page
  // that failed to load), a failed request the bank cares about, a closed tab, or a move
  // to a site isTrusted() rejects.
  private watchPage() {
    const page = this.page;
    const onRequest = (request: Request) => {
      this.requests.add(request);
    };
    const onResponse = (response: Response) => {
      if (!this.requests.has(response.request())) return;
      const document =
        response.request().isNavigationRequest() &&
        response.frame() === page.mainFrame();
      const endpoint = this.endpointOf(response);
      if (!document && !endpoint) return;
      if (document) this.documentStatus = httpStatus(response.status());
      if (endpoint) {
        const method = response.request().method();
        this.lastResponse = {
          endpoint,
          method: method === "POST" || method === "GET" ? method : "other",
          status: httpStatus(response.status()),
        };
      }
      const status = response.status();
      const refused =
        status === 429 ||
        (status === 403 && !(endpoint && this.classifiesOwnReply(endpoint)));
      if (refused || (document && status >= 400)) {
        try {
          checkStatus(status, response.headers()["retry-after"]);
        } catch (error) {
          this.stopper.abort(error);
        }
      }
      if (endpoint) this.responses.push(response);
    };
    const onRequestFailed = (request: Request) => {
      if (this.requests.has(request) && this.failsOnRequestFailure(request)) {
        this.stopper.abort(
          new ConnectionError(
            "unavailable",
            "A request to " + bankLabels[this.bank] + " did not complete.",
          ),
        );
      }
    };
    const onClose = () => {
      this.stopper.abort(
        new ConnectionError("unavailable", "The bank browser page closed."),
      );
    };
    const onNavigation = (frame: Frame) => {
      if (frame !== page.mainFrame()) return;
      const url = new URL(frame.url());
      if (!this.isTrusted(url)) this.stopper.abort(this.leftSite(url));
    };
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfailed", onRequestFailed);
    page.on("framenavigated", onNavigation);
    page.on("close", onClose);
    return () => {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onRequestFailed);
      page.off("framenavigated", onNavigation);
      page.off("close", onClose);
    };
  }

  // The error a failed sync reports. Logs only the stage and status codes: never
  // Error objects, addresses, headers or bodies.
  private failure(error: unknown) {
    const cause: unknown = this.flow.signal.reason;
    const timedOut =
      cause instanceof ConnectionError && cause.reason === "expired";
    if (this.flow.signal.aborted && timedOut) this.logFailure("AttemptTimeout");
    if (this.signal.aborted) return this.signal.reason;
    if (error instanceof ConnectionError) return error;
    this.logFailure(errorKind(error));
    return new ConnectionError(
      "unavailable",
      bankLabels[this.bank] + " could not " + stages[this.currentStage] + ".",
    );
  }

  private logFailure(errorKind: string) {
    console.error(
      JSON.stringify({
        event: "bank_reader_step_failed",
        bank: this.bank,
        stage: this.currentStage,
        errorKind,
        documentStatus: this.documentStatus,
        lastResponse: this.lastResponse,
      }),
    );
  }

  // Marks where the sync is, for the progress line and the failure log.
  protected stage(name: Stage) {
    this.currentStage = name;
    const text = progressText[name]?.(bankLabels[this.bank]);
    if (text) this.progress(text);
  }

  // Waits until one of the screens is visible, or the summary response arrives, and
  // returns the screen's name or the response. A screen named "login" only counts once
  // it has stayed up for restoreWait, because a restored session can show the login
  // form before its account requests finish.
  protected async waitForScreen<Name extends string>(
    screens: Record<Name, Locator>,
    {
      summary,
      since = 0,
      restoreWait = sessionRestoreWait,
      timeout = 45_000,
    }: {
      summary?: Match;
      since?: number;
      restoreWait?: number;
      timeout?: number;
    } = {},
  ): Promise<Name | Response> {
    const seen = summary && this.recorded(summary, since);
    if (seen) return seen;
    const stop = new AbortController();
    const signal = AbortSignal.any([
      this.signal,
      stop.signal,
      AbortSignal.timeout(timeout),
    ]);
    const waitForName = async (name: Name, locator: Locator) => {
      await locator.first().waitFor({ signal, timeout: 0 });
      if (name === "login" && restoreWait > 0) {
        await delay(restoreWait, undefined, { signal });
        await locator.first().waitFor({ signal, timeout: 0 });
      }
      return name;
    };
    const waiting: Promise<Name | Response>[] = (
      Object.entries(screens) as [Name, Locator][]
    ).map(([name, locator]) => waitForName(name, locator));
    if (summary) {
      waiting.push(this.nextResponse(summary, since, signal, 0));
    }
    try {
      return await Promise.race(waiting);
    } finally {
      stop.abort();
    }
  }

  // Where the response log is now; pass it as `since` to wait only for later responses.
  protected mark() {
    return this.responses.length;
  }

  // The first recorded bank response at or after `since` that matches.
  protected recorded(match: Match, since = 0) {
    return this.responses.slice(since).find(match);
  }

  // The first bank response at or after `since` that matches, waiting for it if needed.
  protected waitForResponse(
    match: Match,
    { since = 0, timeout = 45_000 }: { since?: number; timeout?: number } = {},
  ) {
    return this.nextResponse(match, since, this.signal, timeout);
  }

  private async nextResponse(
    match: Match,
    since: number,
    signal: AbortSignal,
    timeout: number,
  ) {
    signal.throwIfAborted();
    const seen = this.recorded(match, since);
    if (seen) return seen;
    return this.page.waitForResponse(
      (response) =>
        this.requests.has(response.request()) &&
        !!this.endpointOf(response) &&
        match(response),
      { signal, timeout },
    );
  }

  // Parses a JSON body. Numbers under `lossless` keys stay strings as written.
  // Unreadable JSON is incomplete.
  protected async readJson(
    source: Response | string,
    { lossless = [] }: { lossless?: readonly string[] } = {},
  ): Promise<unknown> {
    const text = typeof source === "string" ? source : await source.text();
    try {
      return parseLosslessJson(text, lossless);
    } catch (error) {
      if (error instanceof ConnectionError) throw error;
      incomplete("The bank sent unreadable JSON");
    }
  }

  // GETs another address on the same API with the session of `source`, a GET response
  // that just returned account data. Cookies and the host come from the browser; it never
  // follows a redirect. Returns the body text.
  protected async get(
    source: Response,
    url: URL,
    headers: Record<string, string> = {},
  ) {
    if (
      new URL(source.url()).origin !== url.origin ||
      source.request().method() !== "GET"
    ) {
      incomplete();
    }
    const response = await this.page.request.get(url.href, {
      headers: { ...sessionHeaders(source), ...headers },
      signal: this.signal,
      timeout: 30_000,
      maxRedirects: 0,
      maxRetries: 0,
    });
    try {
      checkStatus(response.status(), response.headers()["retry-after"]);
      return await response.text();
    } finally {
      await response.dispose();
    }
  }

  // Throws the error `table` (authErrors by default) lists for this bank error code, if any.
  protected checkAuth(
    code: string | undefined,
    table: Record<string, ConnectionError> = this.authErrors,
  ) {
    if (code !== undefined && Object.hasOwn(table, code)) throw table[code];
  }

  // True when the page shows exactly one copy of `control`, visible, enabled and not
  // aria-disabled, and, for a field, editable.
  protected async isUsable(control: Locator, { editable = false } = {}) {
    return (
      (await control.count()) === 1 &&
      (await control.isVisible()) &&
      (await control.isEnabled()) &&
      (await control.getAttribute("aria-disabled")) !== "true" &&
      (!editable || (await control.isEditable()))
    );
  }

  // Returns `control` when it is usable (see isUsable). Otherwise the bank changed its page,
  // which needs the owner, so the sync fails as blocked.
  protected async expectControl(
    control: Locator,
    what: string,
    { editable = false } = {},
  ) {
    if (!(await this.isUsable(control, { editable }))) {
      throw new ConnectionError(
        "blocked",
        bankLabels[this.bank] + " changed its " + what + ".",
      );
    }
    return control;
  }

  // Fails the sync with `error` as soon as `locator` becomes visible.
  protected failOnSight(locator: Locator, error: ConnectionError) {
    const signal = AbortSignal.any([this.signal, this.finished.signal]);
    void locator
      .filter({ visible: true })
      .first()
      .waitFor({ signal, timeout: 0 })
      .then(
        () => this.stopper.abort(error),
        () => {},
      );
  }

  // Fails the sync with `error` from a page event listener, the way the page guards do.
  protected stopWith(error: unknown) {
    this.stopper.abort(error);
  }

  // The saved bank login from BANK_USERNAME and BANK_PASSWORD.
  protected credentials() {
    if (!username || !password) {
      throw new ConnectionError(
        "credentials",
        "The saved bank login is missing.",
      );
    }
    return { username, password };
  }
}

function httpStatus(status: number) {
  return Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

function errorKind(error: unknown) {
  if (!(error instanceof Error)) return "UnknownError";
  const known = [
    "TimeoutError",
    "TypeError",
    "SyntaxError",
    "AbortError",
    "TargetClosedError",
  ];
  if (known.includes(error.name)) return error.name;
  if (error.message.includes("strict mode violation"))
    return "AmbiguousControl";
  return "Error";
}

// The browser's own application headers, minus the ones the request client sets itself.
function sessionHeaders(source: Response) {
  const headers = { ...source.request().headers() };
  const dropped = [
    "host",
    "cookie",
    "connection",
    "content-length",
    "accept-encoding",
  ];
  for (const key of Object.keys(headers)) {
    if (key.startsWith(":") || dropped.includes(key)) delete headers[key];
  }
  return headers;
}
