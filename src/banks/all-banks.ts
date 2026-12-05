// Bank id → its Bank class. Each bank's code loads only when its sync service asks for it.
import type { BankId } from "../shared/banks.ts";
import type { BankClass } from "./Bank.ts";
import { legacyBrowserBank } from "./LegacyBankAdapter.ts";

const banks: Record<BankId, () => Promise<BankClass>> = {
  "rogers-bank": async () =>
    (await import("./rogers-bank/RogersBank.ts")).RogersBank,
  bmo: async () => (await import("./bmo/BMO.ts")).BMO,
  "eq-bank": async () => (await import("./eq-bank/EQBank.ts")).EQBank,
  nbdb: async () => (await import("./nbdb/NBDB.ts")).NBDB,
  // TEMPORARY: the banks below still run through their old live.ts.
  tangerine: async () =>
    legacyBrowserBank("tangerine", await import("./tangerine/live.ts")),
  amex: async () => legacyBrowserBank("amex", await import("./amex/live.ts")),
  questrade: async () => (await import("./questrade/Questrade.ts")).Questrade,
};

export function loadBank(id: BankId): Promise<BankClass> {
  return banks[id]();
}
