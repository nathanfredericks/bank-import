// Pure planning: which synced transactions are new, and the balance adjustments to reconcile.
import { z } from "zod";
import { BankReadError } from "../banks/Bank.ts";

const sourceId = z.uuid();
const id = z.string().min(1);

const postedSnapshot = z.object({
  kind: z.literal("posted"),
  accounts: z.array(
    z.object({
      id: sourceId,
      transactions: z.array(
        z.object({
          importId: id,
          date: z.iso.date(),
          amountMilliunits: z.int(),
          description: z.string().min(1),
        }),
      ),
    }),
  ),
});
const balanceSnapshot = z.object({
  kind: z.literal("balances"),
  accounts: z.array(z.object({ id: sourceId, balanceMilliunits: z.int() })),
});
export const snapshotSchema = z.discriminatedUnion("kind", [
  postedSnapshot,
  balanceSnapshot,
]);

const ynabAccount = z.object({ id, closed: z.boolean(), deleted: z.boolean() });
const referenceFields = {
  expectedAccounts: z.array(sourceId).min(1),
  excludedAccounts: z.array(sourceId),
  accountMap: z.record(sourceId, id),
};
export const postedReference = z.object({
  ...referenceFields,
  // Inclusive migration boundary: earlier rows were imported by the previous writer.
  cutoffDate: z.iso.date().optional(),
  accounts: z.array(
    ynabAccount.extend({
      // Complete import-ID history for this YNAB account, including deletions.
      transactions: z.array(z.object({ import_id: id.nullable() })),
    }),
  ),
});
export const balanceReference = z.object({
  ...referenceFields,
  accounts: z.array(ynabAccount.extend({ balance: z.int() })),
  adjustmentPayeeId: id,
  payees: z.array(
    z.object({ id, deleted: z.boolean(), transfer_account_id: id.nullable() }),
  ),
  valuationDate: z.iso.date(),
});

export type PostedSnapshot = z.infer<typeof postedSnapshot>;
export type BalanceSnapshot = z.infer<typeof balanceSnapshot>;
export type Snapshot = PostedSnapshot | BalanceSnapshot;
type PostedReference = z.infer<typeof postedReference>;
type BalanceReference = z.infer<typeof balanceReference>;
type Reference = PostedReference | BalanceReference;

function mapAccounts<
  Source extends { id: string },
  Target extends z.infer<typeof ynabAccount>,
>(sources: Source[], reference: Reference & { accounts: Target[] }) {
  const expected = new Set(reference.expectedAccounts);
  const actual = new Set(sources.map((source) => source.id));
  if (
    expected.size !== reference.expectedAccounts.length ||
    actual.size !== sources.length ||
    actual.size !== expected.size ||
    sources.some((source) => !expected.has(source.id))
  ) {
    throw new BankReadError(
      "Snapshot must contain every expected bank account exactly once",
    );
  }
  const excluded = new Set(reference.excludedAccounts);
  if (reference.excludedAccounts.some((value) => !expected.has(value))) {
    throw new BankReadError("Excluded account is not expected");
  }
  const { accountMap } = reference;
  if (
    Object.keys(accountMap).some(
      (key) => !expected.has(key) || excluded.has(key),
    )
  ) {
    throw new BankReadError("Mapped account is excluded or unexpected");
  }

  const used = new Set<string>();
  const mapped = [];
  for (const source of sources) {
    if (excluded.has(source.id)) continue;
    const target = reference.accounts.find(
      (account) => account.id === accountMap[source.id],
    );
    if (!target || used.has(target.id) || target.closed || target.deleted) {
      throw new BankReadError(
        "Each included bank account must match a distinct YNAB account",
      );
    }
    used.add(target.id);
    mapped.push({ source, target });
  }
  return mapped;
}

export function planPosted(
  snapshot: PostedSnapshot,
  reference: PostedReference,
) {
  const transactions = [];
  for (const { source, target } of mapAccounts(snapshot.accounts, reference)) {
    const seen = new Set(target.transactions.map((tx) => tx.import_id));
    for (const tx of source.transactions) {
      if (
        seen.has(tx.importId) ||
        (reference.cutoffDate && tx.date <= reference.cutoffDate)
      ) {
        continue;
      }
      seen.add(tx.importId);
      transactions.push({
        account_id: target.id,
        date: tx.date,
        amount: tx.amountMilliunits,
        import_id: tx.importId,
        payee_name: tx.description,
        cleared: "cleared" as const,
        approved: false,
      });
    }
  }
  return transactions;
}

export function planBalances(
  snapshot: BalanceSnapshot,
  reference: BalanceReference,
) {
  const mapped = mapAccounts(snapshot.accounts, reference);
  if (
    !reference.payees.some(
      (payee) =>
        payee.id === reference.adjustmentPayeeId &&
        !payee.deleted &&
        payee.transfer_account_id === null,
    )
  ) {
    throw new BankReadError("Invalid adjustment payee");
  }
  return mapped.flatMap(({ source, target }) => {
    const delta = source.balanceMilliunits - target.balance;
    if (!Number.isSafeInteger(delta)) {
      throw new BankReadError("Balance delta outside the supported range");
    }
    if (delta === 0) return [];
    return [
      {
        account_id: target.id,
        date: reference.valuationDate,
        amount: delta,
        payee_id: reference.adjustmentPayeeId,
        cleared: "reconciled" as const,
        approved: true,
      },
    ];
  });
}
