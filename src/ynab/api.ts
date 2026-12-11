// YNAB HTTP calls for one budget: accounts, payees, import history and creating transactions.
import { z } from "zod";

const budgetsUrl = "https://api.youneedabudget.com/v1/budgets/";

const account = z.object({
  id: z.string(),
  name: z.string(),
  balance: z.int(),
  closed: z.boolean(),
  deleted: z.boolean(),
});
const payee = z.object({
  id: z.string(),
  name: z.string(),
  deleted: z.boolean(),
  transfer_account_id: z.string().nullable(),
});
const imported = z.object({
  account_id: z.string(),
  import_id: z.string().nullable(),
});
const created = z.object({
  transaction_ids: z.array(z.string()),
  duplicate_import_ids: z.array(z.string()),
});

export type Account = z.infer<typeof account>;
export type Payee = z.infer<typeof payee>;

// A transaction to create, in YNAB's field names.
export type SaveTransaction = {
  account_id: string;
  date: string;
  amount: number;
  cleared: "cleared" | "uncleared" | "reconciled";
  approved: boolean;
  import_id?: string;
  payee_id?: string;
  payee_name?: string;
};

export class YnabApi {
  readonly budgetId: string;
  readonly token: string;

  constructor(budgetId: string, token: string) {
    this.budgetId = budgetId;
    this.token = token;
  }

  async accounts() {
    const data = await this.request("/accounts", z.object({ accounts: z.array(account) }));
    return data.accounts;
  }

  async payees() {
    const data = await this.request("/payees", z.object({ payees: z.array(payee) }));
    return data.payees;
  }

  // YNAB account id → every import ID it has ever held, deleted transactions included.
  async importIds() {
    const data = await this.request(
      "/transactions?last_knowledge_of_server=0",
      z.object({ transactions: z.array(imported) }),
    );
    const byAccount = new Map<string, Set<string>>();
    for (const { account_id, import_id } of data.transactions) {
      if (!import_id) continue;
      const ids = byAccount.get(account_id) ?? new Set<string>();
      ids.add(import_id);
      byAccount.set(account_id, ids);
    }
    return byAccount;
  }

  // Sends every transaction in one request. YNAB must create each one, or report its
  // import ID as already present; anything less fails. There is no retry.
  async createTransactions(transactions: SaveTransaction[]) {
    const result = await this.request("/transactions", created, { transactions });
    const duplicates = new Set(
      result.duplicate_import_ids.filter((id) =>
        transactions.some((transaction) => transaction.import_id === id),
      ),
    );
    const confirmed = result.transaction_ids.length + duplicates.size;
    if (confirmed < transactions.length) {
      throw new Error(
        `YNAB did not create every transaction: ${confirmed} of ${transactions.length} confirmed`,
      );
    }
  }

  private async request<T>(path: string, data: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await fetch(budgetsUrl + this.budgetId + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: {
        Authorization: "Bearer " + this.token,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error("YNAB request failed with HTTP " + response.status);
    return z.object({ data }).parse(await response.json()).data;
  }
}
