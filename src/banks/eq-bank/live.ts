import type { Page, Response } from "playwright";
import type { z } from "zod";
import type { ReaderFlow } from "../../sync/attempt.ts";
import { accountId } from "../Bank.ts";
import { halifaxWindow } from "../../shared/dates.ts";
import {
  askCode,
  credentials,
  decode,
  onBankPage,
  readGet,
  type ReaderPage,
} from "../reader-page.ts";
import { checkStatus, incomplete } from "../connection-errors.ts";
import { buildSnapshot } from "./EQBank.ts";
import { accountList, cardPage, personalResponse } from "./schemas.ts";

const api = "https://web-api.eqbank.ca/web/v1.1";
const tokenUrl = "https://api.eqbank.ca/auth/v3/access-token";
const accountsUrl = api + "/accounts/v2/accounts";

function discovery(r: Response) {
  return r.url() === accountsUrl && r.request().method() === "GET";
}

const emailField = (page: Page) =>
  page.getByRole("textbox", { name: /^email(?: address)?$/i });
const signInButton = (page: Page) =>
  page.getByRole("button", { name: /^(?:sign in|log in)$/i });

async function signIn(page: Page, session: ReaderPage, flow: ReaderFlow) {
  const { signal } = session;
  const { username, password } = credentials();
  flow.progress("Signing in to EQ Bank.");
  session.stage("username");
  await emailField(page).fill(username, { signal });
  session.stage("submit");
  await signInButton(page).click({ signal });
  session.stage("password");
  await page.locator('input[type="password"]').fill(password, { signal });
  session.stage("submit");
  await signInButton(page).click({ signal });
}

async function verifyEmail(page: Page, session: ReaderPage, flow: ReaderFlow) {
  const { pathname } = new URL(page.url());
  if (pathname !== "/u/mfa-email-challenge") {
    throw new Error(`EQ Bank sign-in asked for verification at ${pathname}.`);
  }
  const { signal } = session;
  session.stage("code");
  const code = await askCode(flow, "Email", 6);
  await page
    .locator('input[autocomplete="one-time-code"]')
    .fill(code, { signal });
  session.stage("verification");
  const since = session.mark();
  const [response] = await Promise.all([
    session.next(discovery, since),
    page.getByRole("button", { name: "Verify", exact: true }).click({ signal }),
  ]);
  return response;
}

// Returns the account list response, signing in (and verifying by email) when the saved
// session is gone.
async function openAccounts(page: Page, session: ReaderPage, flow: ReaderFlow) {
  const { signal } = session;
  const restored =
    session.cached(discovery) ??
    (await Promise.race([
      emailField(page)
        .first()
        .waitFor({ signal })
        .then(() => "login" as const),
      session.next(discovery),
    ]));
  if (restored !== "login") return restored;
  await signIn(page, session, flow);
  session.stage("authentication");
  const otp = page.locator('input[autocomplete="one-time-code"]');
  const challenge =
    session.cached(discovery) ??
    (await Promise.race([
      otp
        .first()
        .waitFor({ signal })
        .then(() => "otp" as const),
      session.next(discovery),
    ]));
  return challenge === "otp" ? verifyEmail(page, session, flow) : challenge;
}

// Exported for the sync-result tests.
export function linkedAccountNumbers(
  discovered: z.output<typeof accountList>,
  ids: string[],
) {
  const [personal, card] = ids.map((id) => {
    const [match, ...duplicates] = discovered.filter(
      (a) => accountId(a.accountNumber) === id,
    );
    if (!match || duplicates.length) incomplete();
    return match.accountNumber;
  });
  if (!personal || !card) incomplete();
  return { personal, card };
}

type Source = { page: Page; accounts: Response; signal: AbortSignal };

async function getJson<S extends z.ZodType>(
  { page, accounts, signal }: Source,
  schema: S,
  path: string,
  params: Record<string, string>,
  headers: Record<string, string>,
): Promise<z.output<S>> {
  const url = new URL(api + path);
  url.search = new URLSearchParams(params).toString();
  const raw = await readGet(page, accounts, url, signal, headers);
  return decode(() => schema.parse(JSON.parse(raw)));
}

async function readCardPages(
  source: Source,
  card: string,
  window: HistoryWindow,
) {
  const pages: z.output<typeof cardPage>[] = [];
  for (let offset = 1, count = 1; offset <= count; offset++) {
    const params = { ...window, limit: "100", offset: String(offset) };
    const history = await getJson(
      source,
      cardPage,
      "/transactions/v1.0.0/vs1/card-history",
      params,
      { accountId: card },
    );
    count = history.pageCount;
    pages.push(history);
  }
  return pages;
}

type HistoryWindow = { startDate: string; endDate: string };

export async function readLive(page: Page, ids: string[], flow: ReaderFlow) {
  if (ids.length !== 2 || new Set(ids).size !== 2) incomplete();
  return onBankPage({
    bank: "eq-bank",
    page,
    flow,
    home: "https://secure.eqbank.ca/dashboard",
    trusted: (url) =>
      url.protocol === "https:" &&
      url.port === "" &&
      url.hostname.endsWith(".eqbank.ca"),
    record: (response) => {
      if (discovery(response)) return "account-summary";
      if (response.request().method() === "POST" && response.url() === tokenUrl)
        return "session";
    },
    read: async (session) => {
      const { signal } = session;
      const accounts = await openAccounts(page, session, flow);
      session.stage("accounts");
      checkStatus(accounts.status(), accounts.headers()["retry-after"]);
      const body = await accounts.text();
      const numbers = linkedAccountNumbers(
        decode(() => accountList.parse(JSON.parse(body))),
        ids,
      );
      signal.throwIfAborted();
      flow.connected();
      session.stage("history");
      const { fromDate: startDate, toDate: endDate } = halifaxWindow(90);
      const source = { page, accounts, signal };

      flow.progress("Reading your EQ personal account history.");
      const personal = await getJson(
        source,
        personalResponse,
        "/accounts/" + numbers.personal + "/transactions",
        { fromBookingDate: startDate, toBookingDate: endDate },
        { size: "1000" },
      );
      flow.progress("Reading your EQ card history.");
      const pages = await readCardPages(source, numbers.card, {
        startDate,
        endDate,
      });
      return decode(() =>
        buildSnapshot(
          {
            startDate,
            endDate,
            personal: {
              accountNumber: numbers.personal,
              transactions: personal.Data.Transaction,
            },
            card: { accountNumber: numbers.card, pages },
          },
          ids,
        ),
      );
    },
  });
}
