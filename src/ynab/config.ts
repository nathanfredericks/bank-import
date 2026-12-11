// Reads the YNAB service settings from the environment; a bad setting stops the service at start.
import { z } from "zod";
import { modelFromEnv } from "../shared/ai.ts";
import { bankIds, type BankId } from "../shared/banks.ts";

// Banks whose older transactions were imported before this service. Rows on or before
// the cutoff date are skipped.
const cutoffSettings: Partial<Record<BankId, string>> = {
  "eq-bank": "YNAB_EQ_CUTOFF_DATE",
  tangerine: "YNAB_TANGERINE_CUTOFF_DATE",
  amex: "YNAB_AMEX_CUTOFF_DATE",
};

// YNAB_ACCOUNT_MAP: bank → { our bank account id → YNAB account id, or null to leave it out }.
const accountMaps = z.partialRecord(
  z.enum(bankIds),
  z.record(z.uuid(), z.string().min(1).nullable()),
);

type BankSettings = {
  accountMap: Record<string, string | null>;
  cutoffDate?: string;
};

export function loadBankSettings(env: NodeJS.ProcessEnv) {
  const maps = accountMaps.parse(JSON.parse(env.YNAB_ACCOUNT_MAP ?? "{}"));
  const banks: Partial<Record<BankId, BankSettings>> = {};
  for (const bank of bankIds) {
    const accountMap = maps[bank];
    if (accountMap) banks[bank] = bankSettings(bank, accountMap, env);
  }
  return banks;
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  return {
    writeEnabled: env.YNAB_WRITE_ENABLED === "true",
    budgetId: z.string().regex(/^[a-zA-Z0-9_-]+$/).parse(env.YNAB_BUDGET_ID),
    token: z.string().min(1).parse(env.YNAB_ACCESS_TOKEN),
    adjustmentPayeeId: z.string().min(1).parse(env.YNAB_ADJUSTMENT_PAYEE_ID),
    model: modelFromEnv(env),
    paymentProcessors: (env.PAYMENT_PROCESSORS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
    banks: loadBankSettings(env),
  };
}
export type Config = ReturnType<typeof loadConfig>;

function bankSettings(
  bank: BankId,
  accountMap: Record<string, string | null>,
  env: NodeJS.ProcessEnv,
): BankSettings {
  const ynabIds = Object.values(accountMap).filter((id) => id !== null);
  if (new Set(ynabIds).size !== ynabIds.length) {
    throw new Error("YNAB account map for " + bank + " names a YNAB account twice");
  }
  const cutoffSetting = cutoffSettings[bank];
  if (!cutoffSetting) return { accountMap };
  const cutoffDate = z.iso
    .date({ error: cutoffSetting + " must be a YYYY-MM-DD date" })
    .parse(env[cutoffSetting]);
  return { accountMap, cutoffDate };
}
