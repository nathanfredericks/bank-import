// Previews or imports a sync result into YNAB, and creates pending transactions.
import type { BankId } from "../shared/banks.ts";
import { halifaxDate } from "../shared/dates.ts";
import type { PendingReply, PendingTransaction, SyncResult } from "../shared/sync-result.ts";
import { matchAccounts } from "./accounts.ts";
import { YnabApi, type SaveTransaction } from "./api.ts";
import type { Config } from "./config.ts";
import { newTransactions } from "./new-transactions.ts";
import { matchPayees, payeeCandidates } from "./payee-matching.ts";
import { balanceAdjustments } from "./reconcile.ts";

// Only reads YNAB: no model calls and no writes. Logs how many transactions an import would create.
export async function previewImport(config: Config, bank: BankId, result: SyncResult) {
  const { transactions } = await planImport(config, bank, result);
  console.info(JSON.stringify({ bank, mode: "preview", proposed: transactions.length }));
  return transactions.length;
}

// Creates the new transactions, or the balance adjustments, in one request.
export async function importSyncResult(config: Config, bank: BankId, result: SyncResult) {
  const { api, transactions } = await planImport(config, bank, result);
  if (transactions.length === 0) return;
  if (result.kind === "balances") {
    await api.createTransactions(transactions);
  } else {
    await api.createTransactions(await withPayeeNames(config, api, transactions));
  }
}

// Creates one unapproved, uncleared transaction without an import ID, so YNAB can match it to
// the bank's posted one later. Returns the payee name used (null when the alert has no merchant)
// and the YNAB account's name, for the purchase notice.
export async function createPendingTransaction(
  config: Config,
  pending: PendingTransaction,
): Promise<PendingReply> {
  const settings = config.banks[pending.bank];
  if (!settings) throw new Error("No YNAB account map for " + pending.bank);
  if (!Object.values(settings.accountMap).includes(pending.accountId)) {
    throw new Error("Pending transaction account is not mapped");
  }
  const api = new YnabApi(config.budgetId, config.token);
  const account = (await api.accounts()).find(({ id }) => id === pending.accountId);
  if (!account || account.closed || account.deleted) {
    throw new Error("Pending transaction account is not open in YNAB");
  }

  const transaction: SaveTransaction = {
    account_id: pending.accountId,
    date: pending.date,
    amount: pending.amountMilliunits,
    cleared: "uncleared",
    approved: false,
  };
  if (!pending.merchant) {
    await api.createTransactions([transaction]);
    return { payeeName: null, accountName: account.name };
  }
  const merchant = pending.merchant.slice(0, 200);
  const payeeName = (await payeeNames(config, api, [merchant])).get(merchant) ?? merchant;
  await api.createTransactions([{ ...transaction, payee_name: payeeName }]);
  return { payeeName, accountName: account.name };
}

async function planImport(config: Config, bank: BankId, result: SyncResult) {
  const settings = config.banks[bank];
  if (!settings) throw new Error("No YNAB account map for " + bank);
  const api = new YnabApi(config.budgetId, config.token);
  const ynabAccounts = await api.accounts();
  if (result.kind === "balances") {
    const accounts = matchAccounts(result.accounts, settings.accountMap, ynabAccounts);
    const payees = await api.payees();
    const transactions = balanceAdjustments(accounts, payees, config.adjustmentPayeeId, halifaxDate());
    return { api, transactions };
  }
  const accounts = matchAccounts(result.accounts, settings.accountMap, ynabAccounts);
  const transactions = newTransactions(accounts, await api.importIds(), settings.cutoffDate);
  return { api, transactions };
}

async function withPayeeNames(config: Config, api: YnabApi, transactions: SaveTransaction[]) {
  const merchants = transactions.flatMap((transaction) => transaction.payee_name ?? []);
  const names = await payeeNames(config, api, merchants);
  return transactions.map((transaction) =>
    transaction.payee_name
      ? { ...transaction, payee_name: names.get(transaction.payee_name) ?? transaction.payee_name }
      : transaction,
  );
}

// Merchant → payee name from the model. Empty when no model is set or YNAB's payees can't be
// read; callers then keep the bank's wording.
async function payeeNames(config: Config, api: YnabApi, merchants: string[]) {
  if (!config.model) {
    console.warn("Payee matching kept the bank's wording: AI_API_KEY is not set for the YNAB writer.");
    return new Map<string, string>();
  }
  let payees;
  try {
    payees = await api.payees();
  } catch (error) {
    console.warn("Payee matching skipped: " + String(error));
    return new Map<string, string>();
  }
  const candidates = payeeCandidates(payees, config.adjustmentPayeeId);
  return matchPayees(config.model, merchants, candidates, config.paymentProcessors);
}
