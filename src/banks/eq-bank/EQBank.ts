// EQ Bank: signs in on secure.eqbank.ca (email code when asked) and reads 90 days of personal and card history.
import { createHash } from "node:crypto";
import type { Page, Response } from "playwright";
import type { z } from "zod";
import { halifaxWindow } from "../../shared/dates.ts";
import type { TransactionsSyncResult } from "../../shared/sync-result.ts";
import { accountId, parse } from "../Bank.ts";
import { BrowserBank, type Endpoint } from "../BrowserBank.ts";
import { incomplete } from "../connection-errors.ts";
import { milliunits } from "../money.ts";
import {
  accountList,
  cardPage,
  isoDate,
  personalResponse,
} from "./schemas.ts";

const api = "https://web-api.eqbank.ca/web/v1.1";
const tokenUrl = "https://api.eqbank.ca/auth/v3/access-token";
const accountsUrl = api + "/accounts/v2/accounts";

export class EQBank extends BrowserBank {
  protected readonly bank = "eq-bank";
  protected readonly home = "https://secure.eqbank.ca/dashboard";

  protected isTrusted(url: URL) {
    return (
      url.protocol === "https:" &&
      url.port === "" &&
      url.hostname.endsWith(".eqbank.ca")
    );
  }

  protected endpointOf(response: Response): Endpoint | undefined {
    if (isAccountList(response)) return "account-summary";
    if (response.request().method() === "POST" && response.url() === tokenUrl) {
      return "session";
    }
  }

  // Returns the account list response, signing in (and verifying by email) when the
  // saved session is gone.
  protected async login() {
    const screen = await this.waitForScreen(
      { login: emailField(this.page) },
      { summary: isAccountList, restoreWait: 0 },
    );
    if (screen !== "login") return screen;

    await this.signIn();
    this.stage("authentication");
    const code = this.page.locator('input[autocomplete="one-time-code"]');
    const challenge = await this.waitForScreen(
      { code },
      { summary: isAccountList },
    );
    if (challenge !== "code") return challenge;

    const { pathname } = new URL(this.page.url());
    if (pathname !== "/u/mfa-email-challenge") {
      throw new Error(`EQ Bank sign-in asked for verification at ${pathname}.`);
    }
    this.stage("code");
    await code.fill(await this.askMfaCode("Email", 6), {
      signal: this.signal,
    });
    this.stage("verification");
    const since = this.mark();
    const [summary] = await Promise.all([
      this.waitForResponse(isAccountList, { since }),
      this.page
        .getByRole("button", { name: "Verify", exact: true })
        .click({ signal: this.signal }),
    ]);
    return summary;
  }

  // The email and the password are on separate screens.
  private async signIn() {
    const { username, password } = this.credentials();
    this.progress("Signing in to EQ Bank.");
    this.stage("username");
    await emailField(this.page).fill(username, { signal: this.signal });
    this.stage("submit");
    await signInButton(this.page).click({ signal: this.signal });
    this.stage("password");
    await this.page
      .locator('input[type="password"]')
      .fill(password, { signal: this.signal });
    this.stage("submit");
    await signInButton(this.page).click({ signal: this.signal });
  }

  protected async readAccounts(summary: Response) {
    const listed = parse(accountList, await this.readJson(summary));
    // The personal account is expected first and the card second.
    const [personal, card, ...others] = this.matchAccounts(
      listed,
      (account) => account.accountNumber,
      "subset",
    );
    if (!personal || !card || others.length) incomplete();
    this.connected();
    this.stage("history");
    const { fromDate: startDate, toDate: endDate } = halifaxWindow(90);

    this.progress("Reading your EQ personal account history.");
    const personalNumber = personal.account.accountNumber;
    const history = parse(
      personalResponse,
      await this.readJson(
        await this.get(
          summary,
          apiUrl("/accounts/" + personalNumber + "/transactions", {
            fromBookingDate: startDate,
            toBookingDate: endDate,
          }),
          { size: "1000" },
        ),
      ),
    );

    this.progress("Reading your EQ card history.");
    const cardNumber = card.account.accountNumber;
    const pages: CardPage[] = [];
    for (let offset = 1, count = 1; offset <= count; offset++) {
      const url = apiUrl("/transactions/v1.0.0/vs1/card-history", {
        startDate,
        endDate,
        limit: "100",
        offset: String(offset),
      });
      const page = parse(
        cardPage,
        await this.readJson(
          await this.get(summary, url, { accountId: cardNumber }),
        ),
      );
      count = page.pageCount;
      pages.push(page);
    }

    return buildSyncResult({
      startDate,
      endDate,
      personal: {
        accountNumber: personalNumber,
        transactions: history.Data.Transaction,
      },
      card: { accountNumber: cardNumber, pages },
    });
  }
}

function isAccountList(response: Response) {
  return response.url() === accountsUrl && response.request().method() === "GET";
}

function apiUrl(path: string, params: Record<string, string>) {
  const url = new URL(api + path);
  url.search = new URLSearchParams(params).toString();
  return url;
}

function emailField(page: Page) {
  return page.getByRole("textbox", { name: /^email(?: address)?$/i });
}
function signInButton(page: Page) {
  return page.getByRole("button", { name: /^(?:sign in|log in)$/i });
}

type PersonalRows = z.output<typeof personalResponse>["Data"]["Transaction"];
type CardPage = z.output<typeof cardPage>;
type Input = {
  startDate: string;
  endDate: string;
  personal: { accountNumber: string; transactions: PersonalRows };
  card: { accountNumber: string; pages: CardPage[] };
};

// The sync result for the personal account and the card, in that order.
export function buildSyncResult(input: Input) {
  const personal = accountId(input.personal.accountNumber);
  const card = accountId(input.card.accountNumber);
  return {
    kind: "posted",
    accounts: [
      { id: personal, transactions: personalTransactions(input, personal) },
      { id: card, transactions: cardTransactions(input, card) },
    ],
  } satisfies TransactionsSyncResult;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function eqImportId(account: string, identity: string) {
  return "EQ:" + hash(`tx#${account}#${hash(identity)}`).slice(0, 32);
}

// A debit's amount is the size of the withdrawal, so it is negated.
function personalTransactions(input: Input, account: string) {
  return input.personal.transactions
    .map((row) => {
      const amount = milliunits(row.Amount.Amount);
      return {
        importId: eqImportId(account, row.TransactionId),
        date: row.BookingDateTime,
        amountMilliunits:
          row.CreditDebitIndicator === "Debit" ? -amount : amount,
        description: row.TransactionInformation,
      };
    })
    .filter((row) => row.date >= input.startDate && row.date <= input.endDate);
}

function cardTransactions(input: Input, account: string) {
  const { pages } = input.card;
  const [first] = pages;
  if (
    first?.pageCount !== pages.length ||
    pages.some(
      (page, index) =>
        page.page !== index + 1 || page.pageCount !== first.pageCount,
    )
  ) {
    incomplete("EQ Bank card history is missing pages");
  }
  const transactions = [];
  const occurrences = new Map<string, number>();
  for (const row of pages.flatMap((page) => page.transactions)) {
    const date = row.bookingDateTime.slice(0, 10);
    if (date < input.startDate || date > input.endDate) continue;
    // Rows without a transactionId are identified by a hash of their content, numbered
    // for repeats. The serialization must not change: it fixes the existing import IDs.
    const charge = row.chargeAmount;
    const seed = JSON.stringify([
      row.bookingDateTime.toWellFormed(),
      row.transactionInformation,
      charge
        ? {
            amount: charge.amount ?? null,
            currencyCd: charge.currencyCd ?? null,
          }
        : null,
      { amount: row.amount.amount, currencyCd: row.amount.currencyCd },
    ])
      .replaceAll("\u2028", "\\u2028")
      .replaceAll("\u2029", "\\u2029");
    const occurrence = (occurrences.get(seed) ?? 0) + 1;
    occurrences.set(seed, occurrence);
    // Pending rows still take an occurrence number so a posted row keeps its ID after settling.
    if (row.status === "PENDING") continue;
    transactions.push({
      importId: eqImportId(
        account,
        row.transactionId ?? hash(`${seed}:${occurrence}`),
      ),
      date: parse(isoDate, date),
      amountMilliunits: milliunits(row.amount.amount),
      description: row.transactionInformation,
    });
  }
  return transactions;
}
