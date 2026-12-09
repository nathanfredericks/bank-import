// Base class for every bank: one sync, matching accounts, MFA prompts, and the import-ID helpers.
import { createHash } from "node:crypto";
import { v5 } from "uuid";
import type { z } from "zod";
import type { BankId } from "../shared/banks.ts";
import type { BankFlow } from "../sync/attempt.ts";
import type { SyncResult } from "../shared/sync-result.ts";
import { ConnectionError, incomplete } from "./connection-errors.ts";
import {
  codeLengthPrompt,
  failures,
  type ProgressStep,
} from "../shared/messages.ts";

type MatchMode = "exact" | "subset";

// A bank's class, as all-banks.ts hands it to the sync service.
export type BankClass = new (
  flow: BankFlow,
  expectedAccounts: readonly string[],
) => Bank;

export abstract class Bank {
  protected abstract readonly bank: BankId;
  protected readonly flow: BankFlow;
  protected readonly expectedAccounts: readonly string[];
  // True once connected() has been called: the bank accepted the login.
  protected isConnected = false;

  constructor(flow: BankFlow, expectedAccounts: readonly string[]) {
    this.flow = flow;
    this.expectedAccounts = expectedAccounts;
  }

  // Logs in, reads every expected account, and returns the sync result for YNAB import.
  abstract sync(): Promise<SyncResult>;

  // Aborts when the sync is canceled or times out.
  protected get signal(): AbortSignal {
    return this.flow.signal;
  }

  // Shows one of the fixed progress steps on the connections page.
  protected progress(step: ProgressStep) {
    this.flow.progress(step);
  }

  // Tells the connections page the bank accepted the login. Cancel stops working after this.
  protected connected() {
    this.flow.connected();
    this.isConnected = true;
  }

  // Pairs what the bank listed with the expected accounts. See matchAccounts below.
  protected matchAccounts<T>(
    found: readonly T[],
    accountNumberOf: (account: T) => string,
    mode: MatchMode = "exact",
  ) {
    return matchAccounts(found, accountNumberOf, this.expectedAccounts, mode);
  }

  // Asks the owner which MFA method to use. The answer is always one of `offered`.
  protected async chooseMfaMethod<Method extends string>(
    offered: Method[],
    message?: string,
  ): Promise<Method> {
    if (!offered.length) {
      throw new ConnectionError("blocked", failures.noCodeMethod);
    }
    return (await this.flow.choose(offered, message)) as Method;
  }

  // Asks the owner for the code until it has exactly `digits` digits.
  protected async askMfaCode(method: string, digits: number) {
    let error: string | undefined;
    for (;;) {
      const code = await this.flow.code(method, error, digits);
      if (code.length === digits && /^\d+$/.test(code)) return code;
      error = codeLengthPrompt(digits);
    }
  }

  // Checks bank data against its schema; anything unexpected is incomplete.
  protected parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
    return parse(schema, value);
  }
}

// Checks bank data against its schema; anything unexpected is incomplete.
export function parse<S extends z.ZodType>(
  schema: S,
  value: unknown,
): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const detail = result.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.code}`)
      .join("; ");
    incomplete(detail);
  }
  return result.data;
}

// Returns one { id, account } per expected account, in expected order.
// Each expected account must appear exactly once. "exact" also fails when the bank
// lists any account that is not expected; "subset" ignores those.
export function matchAccounts<T>(
  found: readonly T[],
  accountNumberOf: (account: T) => string,
  expected: readonly string[],
  mode: MatchMode = "exact",
) {
  const listed = found.map((account) => ({
    id: accountId(accountNumberOf(account)),
    account,
  }));
  if (
    mode === "exact" &&
    (listed.length !== expected.length ||
      listed.some(({ id }) => !expected.includes(id)))
  ) {
    // The source IDs (hashes, as in EXPECTED_ACCOUNTS) let the owner fix the setting.
    incomplete(
      "The bank listed a different set of accounts: " +
        JSON.stringify(listed.map(({ id }) => id)),
    );
  }
  return expected.map((id) => {
    const [match, ...duplicates] = listed.filter((item) => item.id === id);
    if (!match) incomplete("An expected account is missing");
    if (duplicates.length) incomplete("An expected account is listed twice");
    return match;
  });
}

export function accountId(number: string) {
  // Persisted in existing YNAB account notes.
  return v5(number, "f47ac10b-58cc-4372-a567-0e02b2c3d479");
}

export function hashedImportId(
  prefix: "AMX" | "TNG",
  account: string,
  bankId: string,
) {
  const digest = createHash("sha256")
    .update(account + "\n" + bankId)
    .digest("hex");
  return prefix + ":" + digest.slice(0, 32);
}

// Transactions with the same amount and date are numbered in the order read.
export function occurrenceImportId(
  counts: Map<string, number>,
  amountMilliunits: number,
  date: string,
) {
  const key = amountMilliunits + ":" + date;
  const occurrence = (counts.get(key) ?? 0) + 1;
  counts.set(key, occurrence);
  return "YNAB:" + key + ":" + occurrence;
}
