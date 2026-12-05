import type { BalanceSnapshot } from "../../ynab/plan.ts";
import { accountId, BankReadError } from "../Bank.ts";
import { portfolioSummary } from "./schemas.ts";

export function readAccounts(raw: unknown, expectedIds: string[]) {
  const [portfolio] = portfolioSummary.parse(raw).data.portfolioSummaryList;
  const accounts = portfolio.accountSummaries.map((account) => ({
    id: accountId(account.acctNo),
    balanceMilliunits: account.accountSummaryEvalByCurrency.CAD.total,
  }));
  const readIds = accounts.map((account) => account.id);
  if (
    readIds.length !== expectedIds.length ||
    new Set(readIds).size !== readIds.length ||
    !readIds.every((id) => expectedIds.includes(id))
  ) {
    throw new BankReadError(
      "NBDB portfolio differs from the expected account list",
    );
  }
  return { kind: "balances", accounts } satisfies BalanceSnapshot;
}
