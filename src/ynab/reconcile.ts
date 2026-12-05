// Pure: the balance adjustments that bring each YNAB account to the bank's balance.
import type { BalancesSyncResult } from "../shared/sync-result.ts";
import type { MatchedAccount } from "./accounts.ts";
import type { Payee, SaveTransaction } from "./api.ts";

type BalanceAccount = BalancesSyncResult["accounts"][number];

// Each adjustment is the bank balance minus the live YNAB balance, so a rerun after a
// failed write posts only what is still missing.
export function balanceAdjustments(
  accounts: MatchedAccount<BalanceAccount>[],
  payees: Payee[],
  adjustmentPayeeId: string,
  date: string,
): SaveTransaction[] {
  const payee = payees.find((candidate) => candidate.id === adjustmentPayeeId);
  if (!payee || payee.deleted || payee.transfer_account_id !== null) {
    throw new Error("Invalid adjustment payee " + adjustmentPayeeId);
  }
  return accounts.flatMap(({ bankAccount, ynabAccount }) => {
    const delta = bankAccount.balanceMilliunits - ynabAccount.balance;
    if (delta === 0) return [];
    return [
      {
        account_id: ynabAccount.id,
        date,
        amount: delta,
        payee_id: adjustmentPayeeId,
        cleared: "reconciled" as const,
        approved: true,
      },
    ];
  });
}
