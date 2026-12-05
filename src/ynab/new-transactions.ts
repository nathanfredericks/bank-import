// Pure: which synced transactions YNAB doesn't have yet, as transactions to create.
import type { TransactionsSyncResult } from "../shared/sync-result.ts";
import type { MatchedAccount } from "./accounts.ts";
import type { SaveTransaction } from "./api.ts";

type PostedAccount = TransactionsSyncResult["accounts"][number];

// YNAB rejects longer payee names.
const payeeNameLimit = 200;

// importIds: YNAB account id → every import ID it holds, deleted transactions included.
// cutoffDate: rows on or before it were imported before this service, so they are skipped.
export function newTransactions(
  accounts: MatchedAccount<PostedAccount>[],
  importIds: Map<string, Set<string>>,
  cutoffDate?: string,
): SaveTransaction[] {
  const transactions: SaveTransaction[] = [];
  for (const { bankAccount, ynabAccount } of accounts) {
    const seen = new Set(importIds.get(ynabAccount.id));
    for (const transaction of bankAccount.transactions) {
      if (seen.has(transaction.importId)) continue;
      if (cutoffDate && transaction.date <= cutoffDate) continue;
      seen.add(transaction.importId);
      transactions.push({
        account_id: ynabAccount.id,
        date: transaction.date,
        amount: transaction.amountMilliunits,
        import_id: transaction.importId,
        payee_name: transaction.description.slice(0, payeeNameLimit),
        cleared: "cleared",
        approved: false,
      });
    }
  }
  return transactions;
}
