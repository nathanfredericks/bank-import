import { z } from "zod";
import type { PostedSnapshot } from "../../ynab/plan.ts";
import {
  BankReadError,
  accountId as deriveAccountId,
  occurrenceImportId,
} from "../Bank.ts";
import { activityResponse, detailResponse, postedRow } from "./schemas.ts";

export function readAccounts(
  detail: unknown,
  activity: unknown,
  expectedAccount: string,
) {
  const { accountDetail } = detailResponse.parse(detail);
  const accountId = deriveAccountId(accountDetail.accountId);
  if (accountId !== expectedAccount)
    throw new BankReadError("Unexpected Rogers account");

  const { activities, totalCount } =
    activityResponse.parse(activity).activitySummary;
  if (totalCount !== activities.length || totalCount >= 1000) {
    throw new BankReadError(
      "Rogers activity completeness could not be established",
    );
  }
  const occurrences = new Map<string, number>();
  const transactions = [];
  for (const candidate of activities) {
    if (!candidate.postedDate) continue;
    const row = postedRow.parse(candidate);
    const amountMilliunits = -row.amount.value;
    const date = z.iso
      .date()
      .parse(amountMilliunits > 0 ? row.postedDate : row.date);
    transactions.push({
      importId: occurrenceImportId(occurrences, amountMilliunits, date),
      date,
      amountMilliunits,
      description: row.merchant.name,
    });
  }
  return {
    kind: "posted",
    accounts: [{ id: accountId, transactions }],
  } satisfies PostedSnapshot;
}
