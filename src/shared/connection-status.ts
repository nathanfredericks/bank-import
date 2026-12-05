// A connection's status and the commands the update mode page sends it.
// The update mode page bundles this file, so it imports only types.
import type { BankId } from "./banks.ts";

// Persisted in status.json; keep these strings.
export const problems = [
  "throttled",
  "blocked",
  "credentials",
  "unavailable",
  "expired",
  "incomplete",
] as const;
export type Problem = (typeof problems)[number];

export type PhaseState =
  | { phase: "choose"; options: string[] }
  | { phase: "code"; method: string }
  | {
      phase:
        | "idle"
        | "working"
        | "fetching"
        | "done"
        | "expired"
        | "failed"
        | "canceled";
    };

export type Status = {
  bank: BankId;
  attempt: string;
  revision: number;
  source?: "owner" | "schedule";
  message: string;
  connected: boolean;
  attention: boolean;
  preview?: boolean;
  problem?: Problem;
  retryAt?: number;
} & PhaseState;

export type Command =
  | { type: "start" | "cancel"; attempt: string; revision: number }
  | { type: "submit"; attempt: string; revision: number; value: string };

// A verification code the owner may submit; the page and the sync both check it.
export const codePattern = /^[a-zA-Z0-9]{1,16}$/;

export function initialStatus(bank: BankId): Status {
  return {
    bank,
    attempt: "",
    revision: 0,
    phase: "idle",
    message: "",
    connected: false,
    attention: false,
  };
}
