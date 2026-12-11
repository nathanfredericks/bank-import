// A connection's status and the commands the connections page sends it.
// The connections page bundles this file, so it imports only types.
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
  // digits: the code's length when the bank gives it, so the page shows one box per digit.
  | { phase: "code"; method: string; digits?: number }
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
  // Finished syncs in a row that needed a code. At codeStreakLimit the bank stops its
  // schedule and imports only when the owner starts it, like EQ Bank (manualStart).
  codeStreak?: number;
  manualStart?: boolean;
  // Scheduled syncs in a row that failed. At failStreakLimit the owner gets a notice.
  failStreak?: number;
  // When the last sync finished (epoch ms).
  lastSyncedAt?: number;
} & PhaseState;

export const codeStreakLimit = 3;
export const failStreakLimit = 3;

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
