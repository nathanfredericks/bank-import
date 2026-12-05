// One function per bank: the raw responses a bank returns → the sync result it sends to YNAB import.
// The golden sync-result tests reach bank code only through this file, so when bank internals
// move, only this file changes. Each function follows the same parse path as the bank's live code.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./bank-settings.ts";
import { activityPage as amexActivityPage } from "../../src/banks/amex/schemas.ts";
import { cardActivity, dashboardCards } from "../../src/banks/amex/Amex.ts";
import {
  bankRows,
  cardRows,
  linkedAccount,
  summaryProducts,
  transactions,
} from "../../src/banks/bmo/BMO.ts";
import { buildSyncResult as buildEqBank } from "../../src/banks/eq-bank/EQBank.ts";
import {
  accountList,
  cardPage,
  personalResponse,
} from "../../src/banks/eq-bank/schemas.ts";
import {
  buildSyncResult as nbdbBalances,
  portfolioAccounts,
} from "../../src/banks/nbdb/NBDB.ts";
import { ConnectionError } from "../../src/banks/connection-errors.ts";
import { matchAccounts, parse } from "../../src/banks/Bank.ts";
import { parseLosslessJson } from "../../src/banks/money.ts";
import {
  accountNumberIn,
  buildSyncResult as buildRogersBank,
} from "../../src/banks/rogers-bank/RogersBank.ts";
import {
  accountsIn as tangerineAccounts,
  buildSyncResult as buildTangerine,
} from "../../src/banks/tangerine/Tangerine.ts";
import { activityPage as tangerineActivityPage } from "../../src/banks/tangerine/schemas.ts";
import type { BankFlow } from "../../src/sync/attempt.ts";
import { installFakeFetch } from "./fake-fetch.ts";

const fixtureRoot = new URL("../fixtures/", import.meta.url);

/** Reads a file under tests/fixtures as text. */
export function readFixture(path: string) {
  return readFileSync(new URL(path, fixtureRoot), "utf8");
}

/** The sync result exactly as it travels to YNAB import: as JSON. */
function asSent(result: unknown): unknown {
  return JSON.parse(JSON.stringify(result));
}

/** The persisted problem kind ("incomplete", "credentials", ...) a failed sync reports. */
export async function syncProblem(sync: () => unknown) {
  try {
    await sync();
  } catch (error) {
    if (error instanceof ConnectionError) return error.reason;
    throw error;
  }
  throw new Error("The sync did not fail");
}

export function bmoSyncResult(input: {
  accountIds: string[];
  /** getMySummary or initCDBSession response. */
  summary: string;
  /** Linked account id → that account's activity response (bank or card). */
  activity: Record<string, string>;
  fromDate: string;
  toDate: string;
}) {
  const products = summaryProducts(parseLosslessJson(input.summary, []));
  const accounts = matchAccounts(
    products,
    (product) => product.accountNumber,
    input.accountIds,
    "subset",
  ).map(({ id, account }) => linkedAccount(id, account, products));
  const result = accounts.map((account) => {
    const text = input.activity[account.id];
    if (text === undefined) throw new Error("No activity fixture for " + account.id);
    const rows = account.card
      ? cardRows(parseLosslessJson(text, ["amount"]), account)
      : bankRows(parseLosslessJson(text, []));
    return {
      id: account.id,
      transactions: transactions(rows, input.fromDate, input.toDate),
    };
  });
  return asSent({ kind: "posted", accounts: result });
}

export function rogersBankSyncResult(input: {
  accountId: string;
  detail: string;
  activity: string;
}) {
  const detail = parseLosslessJson(input.detail, ["value"]);
  const [account] = matchAccounts(
    [accountNumberIn(detail)],
    (number) => number,
    [input.accountId],
  );
  const activity = parseLosslessJson(input.activity, ["value"]);
  return asSent(buildRogersBank(account!.id, activity));
}

export function eqBankSyncResult(input: {
  /** Personal account first, card second. */
  accountIds: string[];
  accounts: string;
  personalTransactions: string;
  cardHistoryPages: string[];
  startDate: string;
  endDate: string;
}) {
  const [personal, card] = matchAccounts(
    parse(accountList, JSON.parse(input.accounts)),
    (account) => account.accountNumber,
    input.accountIds,
    "subset",
  );
  if (!personal || !card) throw new Error("EQ Bank needs a personal account and a card");
  const history = parse(personalResponse, JSON.parse(input.personalTransactions));
  const pages = input.cardHistoryPages.map((text) =>
    parse(cardPage, JSON.parse(text)),
  );
  return asSent(
    buildEqBank({
      startDate: input.startDate,
      endDate: input.endDate,
      personal: {
        accountNumber: personal.account.accountNumber,
        transactions: history.Data.Transaction,
      },
      card: { accountNumber: card.account.accountNumber, pages },
    }),
  );
}

export function nbdbSyncResult(input: {
  accountIds: string[];
  portfolioSummary: string;
}) {
  const found = portfolioAccounts(parseLosslessJson(input.portfolioSummary, []));
  const accounts = matchAccounts(found, (account) => account.acctNo, input.accountIds);
  return asSent(nbdbBalances(accounts));
}

export function tangerineSyncResult(input: {
  accountIds: string[];
  accounts: string;
  activityPages: string[];
  start: string;
  end: string;
}) {
  const lossless = ["amount", "originalAmount", "id"];
  const accounts = matchAccounts(
    tangerineAccounts(parseLosslessJson(input.accounts, lossless)),
    (account) => account.number,
    input.accountIds,
  );
  const pages = input.activityPages.map((text) =>
    parse(tangerineActivityPage, parseLosslessJson(text, lossless)),
  );
  const [first, ...rest] = pages;
  if (!first) throw new Error("Tangerine needs at least one activity page");
  return asSent(
    buildTangerine(accounts, [first, ...rest], {
      start: input.start,
      end: input.end,
    }),
  );
}

export function amexSyncResult(input: {
  accountIds: string[];
  dashboardHtml: string;
  /** Card account_key → its activity pages, in order. */
  activityPages: Record<string, string[]>;
  start: string;
  end: string;
}) {
  const cards = matchAccounts(
    dashboardCards(input.dashboardHtml),
    (card) => card.account_key,
    input.accountIds,
  );
  const accounts = cards.map((match) => {
    const pages = (input.activityPages[match.account.account_key] ?? []).map(
      (text) => parse(amexActivityPage, parseLosslessJson(text, [])),
    );
    return cardActivity(match, pages, { start: input.start, end: input.end });
  });
  return asSent({ kind: "posted", accounts });
}

const questradeLogin = "https://login.questrade.com/oauth2/token";
let questradeSetup: { accountMap: string; tokenFile: string } | undefined;

export function silentFlow(): BankFlow {
  return {
    signal: new AbortController().signal,
    progress() {},
    choose: () => Promise.reject(new Error("No MFA in this test")),
    code: () => Promise.reject(new Error("No MFA in this test")),
    connected() {},
  };
}

/**
 * Questrade is API-only, so this runs its real sync against a fake fetch.
 * The account map is read once per test process; every call in a file must use the same one.
 */
export async function questradeSyncResult(input: {
  /** Linked account id → Questrade account number (QUESTRADE_ACCOUNT_MAP). */
  accountMap: Record<string, string>;
  accountIds: string[];
  token: string;
  accounts: string;
  /** Account number → its balances response. */
  balances: Record<string, string>;
}) {
  const accountMap = JSON.stringify(input.accountMap);
  if (!questradeSetup) {
    const dir = mkdtempSync(join(tmpdir(), "questrade-"));
    questradeSetup = { accountMap, tokenFile: join(dir, "token.json") };
    process.env.QUESTRADE_ACCOUNT_MAP = accountMap;
    process.env.QUESTRADE_TOKEN_FILE = questradeSetup.tokenFile;
  } else if (questradeSetup.accountMap !== accountMap) {
    throw new Error("Use one Questrade account map per test file");
  }
  writeFileSync(
    questradeSetup.tokenFile,
    JSON.stringify({ refreshToken: "fixture-refresh-token-1" }),
  );
  const apiServer = (JSON.parse(input.token) as { api_server: string }).api_server;
  const fake = installFakeFetch({
    routes: [
      { method: "POST", url: questradeLogin, responses: [{ body: input.token }] },
      {
        url: new URL("v1/accounts", apiServer).href,
        responses: [{ body: input.accounts }],
      },
      ...Object.entries(input.balances).map(([number, body]) => ({
        url: new URL("v1/accounts/" + number + "/balances", apiServer).href,
        responses: [{ body }],
      })),
    ],
  });
  try {
    const { Questrade } = await import("../../src/banks/questrade/Questrade.ts");
    return asSent(await new Questrade(silentFlow(), input.accountIds).sync());
  } finally {
    fake.restore();
  }
}
