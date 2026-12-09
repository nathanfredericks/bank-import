// Why a connection failed: invalid credentials, blocked, expired, rate limited (throttled),
// incomplete data or unavailable. The problem strings are persisted in status.json; keep them.
// Messages come from failures in shared/messages.ts; technical detail goes in `detail`, which
// only the server log sees.
import type { Problem } from "../shared/connection-status.ts";
import { failures } from "../shared/messages.ts";

export class ConnectionError extends Error {
  readonly reason: Problem;
  readonly retryAt?: number;
  // For the server log only: statuses, error codes, the control that changed. Never account data.
  readonly detail?: string;
  constructor(
    reason: Problem,
    message: string,
    options: { retryAt?: number; detail?: string } = {},
  ) {
    super(message);
    this.reason = reason;
    this.retryAt = options.retryAt;
    this.detail = options.detail;
  }
}

export function throttled(retryAfter: string | null | undefined) {
  const value = retryAfter?.trim();
  const retryAt =
    value &&
    (/^\d+$/.test(value)
      ? Date.now() + Number(value) * 1000
      : Date.parse(value));
  return new ConnectionError("throttled", failures.throttled, {
    retryAt:
      typeof retryAt === "number" &&
      Number.isSafeInteger(retryAt) &&
      retryAt >= Date.now()
        ? retryAt
        : undefined,
  });
}

// The detail goes to the server log only; it must not contain account data.
export function incomplete(detail?: string): never {
  if (detail) {
    console.error(JSON.stringify({ event: "bank_data_incomplete", detail }));
  }
  throw new ConnectionError("incomplete", failures.incomplete);
}

export function actionRequiredAtBank(): never {
  throw new ConnectionError("blocked", failures.actionAtBank);
}

export function unexpectedPage(): never {
  throw new ConnectionError("unavailable", failures.unknownPage);
}

export function checkStatus(
  status: number,
  retryAfter?: string,
  signingIn = false,
) {
  if (status >= 200 && status < 300) return;
  const detail = "HTTP " + status;
  if (status === 429) throw throttled(retryAfter);
  if (status === 403)
    throw new ConnectionError("blocked", failures.declined, { detail });
  if (signingIn && [400, 401].includes(status)) {
    throw new ConnectionError("credentials", failures.loginRejected, { detail });
  }
  if (status === 401)
    throw new ConnectionError("expired", failures.sessionExpired, { detail });
  throw new ConnectionError("unavailable", failures.bankError, { detail });
}
