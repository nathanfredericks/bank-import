// Why a connection failed: invalid credentials, blocked, expired, rate limited (throttled),
// incomplete data or unavailable. The problem strings are persisted in status.json; keep them.
import { bankLabels, type BankId } from "../shared/banks.ts";
import type { Problem } from "../shared/connection-status.ts";

export class ConnectionError extends Error {
  readonly reason: Problem;
  readonly retryAt?: number;
  constructor(reason: Problem, message: string, retryAt?: number) {
    super(message);
    this.reason = reason;
    this.retryAt = retryAt;
  }
}

export function throttled(retryAfter: string | null | undefined) {
  const value = retryAfter?.trim();
  const retryAt =
    value &&
    (/^\d+$/.test(value)
      ? Date.now() + Number(value) * 1000
      : Date.parse(value));
  return new ConnectionError(
    "throttled",
    "The bank asked us to wait before trying again.",
    typeof retryAt === "number" &&
      Number.isSafeInteger(retryAt) &&
      retryAt >= Date.now()
      ? retryAt
      : undefined,
  );
}

// The detail goes to the server log only; it must not contain account data.
export function incomplete(detail?: string): never {
  if (detail) {
    console.error(JSON.stringify({ event: "bank_data_incomplete", detail }));
  }
  throw new ConnectionError(
    "incomplete",
    "The bank returned incomplete or unexpected account information.",
  );
}

export function actionRequiredAtBank(bank: BankId): never {
  throw new ConnectionError(
    "blocked",
    bankLabels[bank] +
      " requires owner action before this import can continue.",
  );
}

export function unexpectedPage(bank: BankId): never {
  throw new ConnectionError(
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
    throw new ConnectionError("blocked", "The bank declined this request.");
  if (signingIn && [400, 401].includes(status)) {
    throw new ConnectionError("credentials", "The bank declined the saved login.");
  }
  if (status === 401)
    throw new ConnectionError("expired", "Your bank session expired.");
  throw new ConnectionError(
    "unavailable",
    "The bank could not complete the request.",
  );
}
