// Actual keeps a local synced copy. One writer process owns this directory.
import { mkdir } from "node:fs/promises";
import * as api from "@actual-app/api";
import { z } from "zod";

export type ActualAccount = {
  id: string;
  name: string;
  offbudget?: boolean;
  closed?: boolean;
};

export type ActualPayee = { id: string; name: string; transfer_acct?: string | null };

const transaction = z.object({
  id: z.string(),
  date: z.string(),
  amount: z.int(),
  payee: z.string().nullable().optional(),
  imported_id: z.string().nullable().optional(),
  imported_payee: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  cleared: z.boolean(),
  reconciled: z.boolean(),
  tombstone: z.boolean().optional(),
  is_parent: z.boolean().optional(),
  is_child: z.boolean().optional(),
  transfer_id: z.string().nullable().optional(),
});

export type ActualTransaction = z.infer<typeof transaction>;
export type TransactionInput = Pick<ActualTransaction, "id" | "date" | "amount" | "cleared" | "reconciled">
  & Partial<Pick<ActualTransaction, "payee" | "imported_id" | "imported_payee" | "notes">>;

export interface ActualClient {
  sync(): Promise<unknown>;
  accounts(): Promise<ActualAccount[]>;
  payees(): Promise<ActualPayee[]>;
  transactions(account: string): Promise<ActualTransaction[]>;
  add(account: string, rows: TransactionInput[]): Promise<unknown>;
  update(id: string, fields: Partial<TransactionInput>): Promise<unknown>;
  createPayee(name: string): Promise<string>;
}

export async function openActual(config: {
  serverURL: string;
  syncId: string;
  sessionToken: string;
  encryptionPassword?: string;
  dataDir: string;
}): Promise<ActualClient> {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await api.init({
    dataDir: config.dataDir,
    serverURL: config.serverURL,
    sessionToken: config.sessionToken,
  });
  try {
    await api.downloadBudget(config.syncId, { password: config.encryptionPassword });
  } catch (error) {
    await api.shutdown();
    throw error;
  }

  return localActualClient();
}

export function localActualClient(): ActualClient {
  return {
    sync: api.sync,
    accounts: api.getAccounts,
    payees: api.getPayees,
    async transactions(account) {
      const query = api.q("transactions")
        .filter({ account })
        .withDead()
        .select([
          "id", "date", "amount", "payee", "imported_id", "imported_payee", "notes",
          "cleared", "reconciled", "tombstone", "is_parent", "is_child", "transfer_id",
        ]);
      return z.object({ data: z.array(transaction) }).parse(await api.runQuery(query)).data;
    },
    add: (account, rows) => api.addTransactions(account, rows.map(row => ({
      ...row,
      imported_id: row.imported_id ?? undefined,
      imported_payee: row.imported_payee ?? undefined,
      notes: row.notes ?? undefined,
    })), {
      runTransfers: false,
      learnCategories: false,
    }),
    update: api.updateTransaction,
    createPayee: (name) => api.createPayee({ name }),
  };
}

