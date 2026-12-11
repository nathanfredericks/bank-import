// The Pushover notice for a purchase alert, in the original Bank Import wording:
// "$12.34 at Tim Hortons was approved on your Rogers World Elite Mastercard."
import { bankLabels } from "../shared/banks.ts";
import type { PendingReply, PendingTransaction } from "../shared/sync-result.ts";

const dollars = new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" });

// reply is undefined when YNAB import didn't answer; the notice then uses the alert's own words.
export function purchaseNotice(
  transaction: PendingTransaction,
  reply: PendingReply | undefined,
  actualURL?: string,
) {
  const amount = dollars.format(-transaction.amountMilliunits / 1000);
  const payee = reply ? reply.payeeName : (transaction.merchant ?? null);
  const account = reply?.accountName ?? bankLabels[transaction.bank] + " card";
  return {
    title: "Transaction Approved",
    message: (payee ? `${amount} at ${payee}` : amount) + ` was approved on your ${account}.`,
    priority: 1,
    sound: "cashregister",
    url: actualURL ?? "ynab://",
    urlTitle: actualURL ? "Open Actual Budget" : "Open YNAB",
  };
}
