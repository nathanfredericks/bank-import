// Imported by the owner page build, so this file must not import anything.
export const bankIds = [
  "bmo",
  "rogers-bank",
  "eq-bank",
  "nbdb",
  "questrade",
  "tangerine",
  "amex",
] as const;
export type BankId = (typeof bankIds)[number];

export const bankLabels = {
  bmo: "BMO",
  "rogers-bank": "Rogers Bank",
  "eq-bank": "EQ Bank",
  nbdb: "NBDB",
  questrade: "Questrade",
  tangerine: "Tangerine",
  amex: "American Express Canada",
} as const satisfies Record<BankId, string>;

// The owner starts these imports; the others start on a schedule once authorized.
export const manualStartBanks: readonly BankId[] = [
  "eq-bank",
  "tangerine",
  "amex",
];
// Questrade renews its own authorization, so its page has no start button.
export const noStartButtonBanks: readonly BankId[] = ["questrade"];

export const problems = [
  "throttled",
  "blocked",
  "credentials",
  "unavailable",
  "expired",
  "incomplete",
] as const;
export type Problem = (typeof problems)[number];

export class ReaderError extends Error {
  readonly reason: Problem;
  readonly retryAt?: number;
  constructor(reason: Problem, message: string, retryAt?: number) {
    super(message);
    this.reason = reason;
    this.retryAt = retryAt;
  }
}

export interface ReaderFlow {
  signal: AbortSignal;
  progress(text: string): void;
  choose(methods: string[], message?: string): Promise<string>;
  code(method: string, error?: string): Promise<string>;
  connected(): void;
}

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
