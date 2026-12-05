// The banks we sync, their display names, and which ones the update mode page can start.
// The update mode page bundles this file, so it must not import anything.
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

export function isBankId(value: unknown): value is BankId {
  return (
    typeof value === "string" && (bankIds as readonly string[]).includes(value)
  );
}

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
