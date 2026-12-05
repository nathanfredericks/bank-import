// Bank id → its Bank class. Each bank's code loads only when its sync service asks for it.
import type { BankId } from "../shared/banks.ts";
import type { BankClass } from "./Bank.ts";

const banks: Record<BankId, () => Promise<BankClass>> = {
  "rogers-bank": async () =>
    (await import("./rogers-bank/RogersBank.ts")).RogersBank,
  bmo: async () => (await import("./bmo/BMO.ts")).BMO,
  "eq-bank": async () => (await import("./eq-bank/EQBank.ts")).EQBank,
  nbdb: async () => (await import("./nbdb/NBDB.ts")).NBDB,
  tangerine: async () => (await import("./tangerine/Tangerine.ts")).Tangerine,
  amex: async () => (await import("./amex/Amex.ts")).Amex,
  questrade: async () => (await import("./questrade/Questrade.ts")).Questrade,
};

export function loadBank(id: BankId): Promise<BankClass> {
  return banks[id]();
}
