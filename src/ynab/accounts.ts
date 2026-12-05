// Matches the bank accounts in a sync result to their YNAB accounts using the configured account map.
import type { Account } from "./api.ts";

export type MatchedAccount<BankAccount> = { bankAccount: BankAccount; ynabAccount: Account };

// The result must hold exactly the configured bank accounts, in any order. A null mapping
// leaves an account out; every other account needs an open YNAB account.
export function matchAccounts<BankAccount extends { id: string }>(
  bankAccounts: BankAccount[],
  accountMap: Record<string, string | null>,
  ynabAccounts: Account[],
): MatchedAccount<BankAccount>[] {
  const ids = new Set(bankAccounts.map((account) => account.id));
  const expected = Object.keys(accountMap);
  if (
    ids.size !== bankAccounts.length ||
    ids.size !== expected.length ||
    expected.some((id) => !ids.has(id))
  ) {
    throw new Error("Sync result must contain every expected bank account exactly once");
  }

  const matched = [];
  for (const bankAccount of bankAccounts) {
    const ynabId = accountMap[bankAccount.id];
    if (ynabId === null) continue;
    const ynabAccount = ynabAccounts.find((account) => account.id === ynabId);
    if (!ynabAccount || ynabAccount.closed || ynabAccount.deleted) {
      throw new Error("Bank account " + bankAccount.id + " must map to an open YNAB account");
    }
    matched.push({ bankAccount, ynabAccount });
  }
  return matched;
}
