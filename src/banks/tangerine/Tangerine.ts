import type { z } from "zod";
import type { PostedSnapshot } from "../../ynab/plan.ts";
import { accountId, BankReadError, hashedImportId } from "../Bank.ts";
import { accountSummary, activityPage } from "./schemas.ts";

type Rows = z.infer<typeof activityPage>["transactions"];
export type ActivityPage = z.infer<typeof activityPage>;

export function validateAccounts(raw: unknown, expectedIds: string[]) {
  const { accounts } = accountSummary.parse(raw);
  const ids = accounts.map((account) => accountId(account.number));
  if (
    ids.length !== expectedIds.length ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !expectedIds.includes(id))
  ) {
    throw new BankReadError("Unexpected Tangerine account set");
  }
  return accounts;
}

// Split children add up to their parent's original amount, which is what the bank posted.
function checkSplits(rows: Rows) {
  const groups = new Map<string, Rows>();
  for (const row of rows.filter(
    (candidate) => candidate.is_split_child !== null,
  )) {
    if (!row.parent_transaction_id)
      throw new BankReadError("Incomplete Tangerine split");
    const key = row.account_id + "\n" + row.parent_transaction_id;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const [parent, ...others] = group.filter(
      (row) => row.is_split_child === false,
    );
    const total = group.reduce((sum, row) => sum + row.amount, 0);
    if (
      !parent ||
      others.length ||
      total !== parent.originalAmount ||
      group.some((row) => row.posted_date !== parent.posted_date)
    ) {
      throw new BankReadError("Incomplete Tangerine split");
    }
  }
}

export function readAccounts(
  accounts: z.infer<typeof accountSummary>["accounts"],
  pages: [ActivityPage, ...ActivityPage[]],
  start: string,
  end: string,
) {
  const total = pages[0].meta.totalCount;
  const rows = pages.flatMap((page) => page.transactions);
  const identities = new Set(rows.map((row) => row.account_id + ":" + row.id));
  if (
    rows.length !== total ||
    pages.some((page) => page.meta.totalCount !== total)
  ) {
    throw new BankReadError("Incomplete Tangerine activity");
  }
  if (
    identities.size !== rows.length ||
    rows.some(
      (row) => !accounts.some((account) => account.number === row.account_id),
    )
  ) {
    throw new BankReadError("Invalid Tangerine transaction identity");
  }
  checkSplits(rows);
  return {
    kind: "posted",
    accounts: accounts.map((account) => {
      const id = accountId(account.number);
      const transactions = rows
        .filter(
          (row) =>
            row.account_id === account.number &&
            row.is_split_child !== true &&
            row.posted_date >= start &&
            row.posted_date <= end,
        )
        .map((row) => {
          if (
            row.is_split_child === null &&
            row.amount !== row.originalAmount
          ) {
            throw new BankReadError("Unexpected Tangerine amount adjustment");
          }
          return {
            importId: hashedImportId("TNG", id, row.id),
            date: row.posted_date,
            amountMilliunits:
              row.is_split_child === false ? row.originalAmount : row.amount,
            description: row.description,
          };
        });
      return { id, transactions };
    }),
  } satisfies PostedSnapshot;
}
