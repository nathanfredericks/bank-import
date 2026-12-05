// Bank id → its Bank class. Each bank's code loads only when its sync service asks for it.
import type { BankId } from "../shared/banks.ts";
import type { BankClass } from "./Bank.ts";
import { legacyApiBank, legacyBrowserBank } from "./LegacyBankAdapter.ts";

const banks: Record<BankId, () => Promise<BankClass>> = {
  "rogers-bank": async () =>
    (await import("./rogers-bank/RogersBank.ts")).RogersBank,
  // TEMPORARY: the banks below still run through their old live.ts.
  bmo: async () => legacyBrowserBank("bmo", await import("./bmo/live.ts")),
  "eq-bank": async () =>
    legacyBrowserBank("eq-bank", await import("./eq-bank/live.ts")),
  nbdb: async () => legacyBrowserBank("nbdb", await import("./nbdb/live.ts")),
  tangerine: async () =>
    legacyBrowserBank("tangerine", await import("./tangerine/live.ts")),
  amex: async () => legacyBrowserBank("amex", await import("./amex/live.ts")),
  questrade: async () =>
    legacyApiBank("questrade", await import("./questrade/live.ts")),
};

export function loadBank(id: BankId): Promise<BankClass> {
  return banks[id]();
}
