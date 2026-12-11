// What a sync sends to YNAB import, and what a purchase email sends as a pending transaction.
// The YNAB service parses both once when they arrive; everyone else uses the types.
import { z } from "zod";

const accountId = z.uuid(); // our stable id for a bank account (see banks/Bank.ts accountId)

const transactionsSyncResult = z.object({
  kind: z.literal("posted"),
  accounts: z.array(
    z.object({
      id: accountId,
      transactions: z.array(
        z.object({
          importId: z.string().min(1),
          date: z.iso.date(),
          amountMilliunits: z.int(),
          description: z.string().min(1),
        }),
      ),
    }),
  ),
});

const balancesSyncResult = z.object({
  kind: z.literal("balances"),
  accounts: z.array(z.object({ id: accountId, balanceMilliunits: z.int() })),
});

export const syncResultSchema = z.discriminatedUnion("kind", [
  transactionsSyncResult,
  balancesSyncResult,
]);

export type TransactionsSyncResult = z.infer<typeof transactionsSyncResult>;
export type BalancesSyncResult = z.infer<typeof balancesSyncResult>;
export type SyncResult = z.infer<typeof syncResultSchema>;

// POST /pending body. Reply: 200 PendingReply.
export const pendingTransactionSchema = z.strictObject({
  messageId: z.string().min(1), // RFC Message-ID without angle brackets
  bank: z.enum(["bmo", "eq-bank", "rogers-bank"]),
  accountId: z.string().min(1), // YNAB account id
  date: z.iso.date(),
  amountMilliunits: z.int().negative(),
  merchant: z.string().min(1).optional(), // as written in the alert; EQ alerts have none
});
export type PendingTransaction = z.infer<typeof pendingTransactionSchema>;

// POST /snapshot reply: 200 { preview: boolean }.
export type ImportReply = { preview: boolean };
// payeeName is null when the alert names no merchant; accountName is the YNAB account's name.
export type PendingReply = { payeeName: string | null; accountName: string; alreadyRecorded?: boolean };
