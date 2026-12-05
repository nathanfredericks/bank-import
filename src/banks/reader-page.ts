import type { Frame, Locator, Page, Request, Response } from "playwright";
import {
  bankLabels,
  ReaderError,
  type BankId,
  type ReaderFlow,
} from "../flow.ts";
import { visible } from "./locators.ts";
import { throttled } from "./throttle.ts";

const username = process.env.BANK_USERNAME;
const password = process.env.BANK_PASSWORD;

// Time a bank's app gets to restore a saved session before its login form is treated as real.
export const sessionRestoreWait = 3_000;

export function incomplete(): never {
  throw new ReaderError(
    "incomplete",
    "The bank returned incomplete or unexpected account information.",
  );
}

export function ownerActionRequired(bank: BankId): never {
  throw new ReaderError(
    "blocked",
    bankLabels[bank] +
      " requires owner action before this import can continue.",
  );
}

export function unexpectedPage(bank: BankId): never {
  throw new ReaderError(
    "unavailable",
    bankLabels[bank] + " did not present the expected banking controls.",
  );
}

export function checkStatus(
  status: number,
  retryAfter?: string,
  signingIn = false,
) {
  if (status >= 200 && status < 300) return;
  if (status === 429) throw throttled(retryAfter);
  if (status === 403)
    throw new ReaderError("blocked", "The bank declined this request.");
  if (signingIn && [400, 401].includes(status)) {
    throw new ReaderError("credentials", "The bank declined the saved login.");
  }
  if (status === 401)
    throw new ReaderError("expired", "Your bank session expired.");
  throw new ReaderError(
    "unavailable",
    "The bank could not complete the request.",
  );
}

// Runs every racer under a signal that aborts once the first one settles.
export async function firstOf<T>(
  signal: AbortSignal,
  racers: ((waiting: AbortSignal) => Promise<T>)[],
) {
  const stop = new AbortController();
  const waiting = AbortSignal.any([signal, stop.signal]);
  try {
    return await Promise.race(racers.map((racer) => racer(waiting)));
  } finally {
    stop.abort();
  }
}

export async function askCode(
  flow: ReaderFlow,
  method: string,
  digits: number,
) {
  let error: string | undefined;
  for (;;) {
    const code = await flow.code(method, error);
    flow.signal.throwIfAborted();
    if (code.length === digits && /^\d+$/.test(code)) return code;
    error = `Enter the ${digits}-digit verification code.`;
  }
}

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
type Endpoint =
  | "sign-in"
  | "verification"
  | "session"
  | "account-summary"
  | "activity";
type Exchange = {
  endpoint: Endpoint;
  method: "GET" | "POST" | "other";
  status: number | null;
};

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

function httpStatus(status: number) {
  return Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

type Match = (response: Response) => boolean;
export type ReaderPage = {
  signal: AbortSignal;
  stage(value: Stage): void;
  cached(match: Match, since?: number): Response | undefined;
  after(response: Response): number;
  mark(): number;
  next(
    match: Match,
    since?: number,
    signal?: AbortSignal,
    timeout?: number,
  ): Promise<Response>;
  watchLocator(locator: Locator, error: ReaderError): void;
};

type PageWatch = {
  page: Page;
  trusted: (url: URL) => boolean;
  record: (response: Response) => Endpoint | undefined;
};
type BankPageOptions<T> = PageWatch & {
  bank: BankId;
  flow: ReaderFlow;
  home: string;
  read: (session: ReaderPage) => Promise<T>;
  signal?: AbortSignal;
};

// What the failure log reports; updated as the read moves through the bank's pages.
type Progress = {
  stage: Stage;
  documentStatus: number | null;
  lastResponse: Exchange | null;
};
type Run = { signal: AbortSignal; stop: AbortController; progress: Progress };

// Collects the bank's own responses and aborts the run on a refusal, a closed page or an
// untrusted navigation.
function listen({ page, trusted, record }: PageWatch, { stop, progress }: Run) {
  const received: Response[] = [];
  const requests = new WeakSet<Request>();
  const onRequest = (request: Request) => {
    requests.add(request);
  };
  const onResponse = (response: Response) => {
    if (!requests.has(response.request())) return;
    const document =
      response.request().isNavigationRequest() &&
      response.frame() === page.mainFrame();
    const endpoint = record(response);
    if (!document && !endpoint) return;
    if (document) progress.documentStatus = httpStatus(response.status());
    if (endpoint) {
      const method = response.request().method();
      progress.lastResponse = {
        endpoint,
        method: method === "POST" || method === "GET" ? method : "other",
        status: httpStatus(response.status()),
      };
    }
    try {
      if (
        [403, 429].includes(response.status()) ||
        (document && response.status() >= 400)
      ) {
        checkStatus(response.status(), response.headers()["retry-after"]);
      }
    } catch (error) {
      stop.abort(error);
    }
    if (endpoint) received.push(response);
  };
  const onClose = () => {
    stop.abort(new ReaderError("unavailable", "The bank browser page closed."));
  };
  const onNavigation = (frame: Frame) => {
    if (frame === page.mainFrame() && !trusted(new URL(frame.url()))) {
      stop.abort(
        new ReaderError(
          "blocked",
          "The bank opened an unrecognized sign-in page.",
        ),
      );
    }
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("framenavigated", onNavigation);
  page.on("close", onClose);
  const detach = () => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("framenavigated", onNavigation);
    page.off("close", onClose);
  };
  return { received, requests, detach };
}

function readerPage(
  { bank, flow, page, record }: BankPageOptions<unknown>,
  { signal, stop, progress }: Run,
  { received, requests }: ReturnType<typeof listen>,
): ReaderPage {
  return {
    signal,
    stage(value) {
      progress.stage = value;
      const text = progressText[value]?.(bankLabels[bank]);
      if (text) flow.progress(text);
    },
    cached: (match, since = 0) => received.slice(since).find(match),
    after(response) {
      const index = received.indexOf(response);
      if (index < 0) incomplete();
      return index + 1;
    },
    mark: () => received.length,
    async next(match, since = 0, waiting = signal, timeout = 45_000) {
      waiting.throwIfAborted();
      const found = received.slice(since).find(match);
      if (found) return found;
      const isNext = (response: Response) =>
        requests.has(response.request()) &&
        !!record(response) &&
        match(response);
      return page.waitForResponse(isNext, { signal: waiting, timeout });
    },
    watchLocator(locator, error) {
      void visible(locator)
        .first()
        .waitFor({ signal, timeout: 0 })
        .then(
          () => stop.abort(error),
          () => {},
        );
    },
  };
}

async function openHome(
  { page, home, trusted }: PageWatch & { home: string },
  run: Run,
) {
  const response = await page.goto(home, {
    waitUntil: "domcontentloaded",
    signal: run.signal,
    timeout: 45_000,
  });
  if (!trusted(new URL(page.url()))) {
    throw new ReaderError(
      "blocked",
      "The bank opened an unrecognized sign-in page.",
    );
  }
  if (response) {
    run.progress.documentStatus = httpStatus(response.status());
    checkResponse(response);
  }
}

function logStepFailure(bank: BankId, progress: Progress, errorKind: string) {
  const { stage, documentStatus, lastResponse } = progress;
  console.error(
    JSON.stringify({
      event: "bank_reader_step_failed",
      bank,
      stage,
      errorKind,
      documentStatus,
      lastResponse,
    }),
  );
}

// The error to throw for a failed read; never logs Error objects, locations, headers or bodies.
function readFailure(
  error: unknown,
  { bank, flow }: BankPageOptions<unknown>,
  run: Run,
) {
  const cause: unknown = flow.signal.reason;
  const timedOut = cause instanceof ReaderError && cause.reason === "expired";
  if (flow.signal.aborted && timedOut)
    logStepFailure(bank, run.progress, "AttemptTimeout");
  if (run.signal.aborted) return run.signal.reason;
  if (error instanceof ReaderError) return error;
  logStepFailure(bank, run.progress, errorKind(error));
  const action = stages[run.progress.stage];
  return new ReaderError(
    "unavailable",
    bankLabels[bank] + " could not " + action + ".",
  );
}

export async function onBankPage<T>(options: BankPageOptions<T>): Promise<T> {
  const { flow, read } = options;
  flow.signal.throwIfAborted();
  const stop = new AbortController();
  const signal = AbortSignal.any([
    flow.signal,
    stop.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  const progress: Progress = {
    stage: "entry",
    documentStatus: null,
    lastResponse: null,
  };
  const run = { signal, stop, progress };
  const listener = listen(options, run);
  const session = readerPage(options, run, listener);
  try {
    flow.progress("Opening your bank in the saved browser.");
    session.stage("navigation");
    await openHome(options, run);
    session.stage("discovery");
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
    signal.throwIfAborted();
    const result = await Promise.race([aborted, read(session)]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    throw readFailure(error, options, run);
  } finally {
    listener.detach();
    stop.abort();
  }
}

export function credentials() {
  if (!username || !password) {
    throw new ReaderError("credentials", "The saved bank login is missing.");
  }
  return { username, password };
}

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

export function checkResponse(response: {
  status(): number;
  headers(): Record<string, string>;
}) {
  checkStatus(response.status(), response.headers()["retry-after"]);
}

// A read uses only the session of the bank page that just returned account data.
// Keep the browser's application headers on that exact API origin, even on a redirect.
export async function readGet(
  page: Page,
  source: Response,
  url: URL,
  signal: AbortSignal,
  extra: Record<string, string> = {},
) {
  signal.throwIfAborted();
  if (
    new URL(source.url()).origin !== url.origin ||
    source.request().method() !== "GET"
  ) {
    incomplete();
  }
  const response = await page.request.get(url.href, {
    headers: { ...sessionHeaders(source), ...extra },
    signal,
    timeout: 30_000,
    maxRedirects: 0,
    maxRetries: 0,
  });
  try {
    checkResponse(response);
    return await response.text();
  } finally {
    await response.dispose();
  }
}

export function decode<T>(parse: () => T): T {
  try {
    return parse();
  } catch {
    incomplete();
  }
}
