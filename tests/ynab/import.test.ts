// Tests for previewing and importing sync results and creating pending transactions, with fake YNAB and model replies.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  pendingTransactionSchema,
  syncResultSchema,
  type PendingTransaction,
} from "../../src/shared/sync-result.ts";
import { loadConfig } from "../../src/ynab/config.ts";
import {
  createPendingTransaction,
  importSyncResult,
  previewImport,
} from "../../src/ynab/import.ts";

const source = "734d5360-4ba4-57e9-ab13-4581a4480d71";
const otherSource = "e00dda17-ab80-5937-b57b-35ef75e6af0c";
const date = "2026-11-22";
const account = { id: "target", name: "Rogers World Elite Mastercard", balance: 500, closed: false, deleted: false };
const payees = [
  { id: "market", name: "Market", transfer_account_id: null, deleted: false },
  { id: "adjust", name: "Adjustment", transfer_account_id: null, deleted: false },
  { id: "closed", name: "Old Market", transfer_account_id: null, deleted: true },
  { id: "transfer", name: "Transfer : Other", transfer_account_id: "other", deleted: false },
];
const row = {
  amountMilliunits: -900,
  importId: "YNAB:-900:" + date + ":1",
  date,
  description: "SQ *MARKET 309",
};
const posted = syncResultSchema.parse({
  kind: "posted",
  accounts: [{ id: source, transactions: [row] }],
});
const balances = syncResultSchema.parse({
  kind: "balances",
  accounts: [{ id: source, balanceMilliunits: 750 }],
});
const purchase: PendingTransaction = pendingTransactionSchema.parse({
  bank: "bmo",
  accountId: "target",
  date,
  amountMilliunits: -900,
  messageId: "receipt@bank",
});
const env = {
  YNAB_WRITE_ENABLED: "true",
  YNAB_BUDGET_ID: "budget",
  YNAB_ACCESS_TOKEN: "fixture",
  YNAB_ADJUSTMENT_PAYEE_ID: "adjust",
  YNAB_EQ_CUTOFF_DATE: date,
  YNAB_TANGERINE_CUTOFF_DATE: date,
  YNAB_AMEX_CUTOFF_DATE: date,
  AI_BASE_URL: "https://model.invalid/v1",
  AI_MODEL: "fixture",
  AI_API_KEY: "fixture",
  YNAB_ACCOUNT_MAP: JSON.stringify(
    Object.fromEntries(
      ["bmo", "nbdb", "questrade", "eq-bank", "tangerine", "amex"].map((bank) => [bank, { [source]: "target" }]),
    ),
  ),
};
const withoutModel = { ...env, AI_API_KEY: undefined };

type Body = Record<string, unknown>;
function setup(t: TestContext) {
  const requests: string[] = [];
  const writes: Body[] = [];
  const prompts: Body[] = [];
  const mock = {
    requests,
    writes,
    prompts,
    balance: account.balance,
    importIds: [] as string[],
    accounts: [account],
    modelAnswer: () => Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: '{"payees":["Market"]}' }] }] }),
    historyStatus: 200,
    create: async (transactions: Body[]): Promise<Response> => {
      for (const transaction of transactions) mock.balance += Number(transaction.amount);
      return Response.json({
        data: { transaction_ids: transactions.map((_, i) => "created-" + i), duplicate_import_ids: [] },
      });
    },
  };
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/v1\/budgets\/budget/, "") + url.search;
    requests.push(init.method + " " + path);
    if (url.hostname === "model.invalid" && path === "/v1/responses") {
      prompts.push(JSON.parse(String(init.body)));
      return mock.modelAnswer();
    }
    assert.equal(url.hostname, "api.youneedabudget.com");
    if (init.method === "POST") {
      assert.equal(path, "/transactions");
      const { transactions } = JSON.parse(String(init.body)) as { transactions: Body[] };
      writes.push(...transactions);
      return mock.create(transactions);
    }
    if (path === "/accounts") {
      const accounts = mock.accounts.map((a) => ({ ...a, balance: mock.balance }));
      return Response.json({ data: { accounts } });
    }
    if (path === "/transactions?last_knowledge_of_server=0") {
      if (mock.historyStatus !== 200) return new Response(null, { status: mock.historyStatus });
      const transactions = mock.importIds.map((import_id) => ({ account_id: "target", import_id, deleted: true }));
      return Response.json({ data: { transactions } });
    }
    if (path === "/payees") return Response.json({ data: { payees } });
    throw new Error("Unexpected mock route " + path);
  });
  return mock;
}

test("preview only reads YNAB, asks no model and reports the proposal count", async (t) => {
  const mock = setup(t);
  const config = loadConfig({ ...env, YNAB_WRITE_ENABLED: "false" });
  assert.equal(await previewImport(config, "bmo", posted), 1);
  assert.equal(await previewImport(config, "questrade", balances), 1);
  await assert.rejects(previewImport(config, "bmo", { ...posted, accounts: [] }), /expected bank account/);
  assert.ok(mock.requests.every((request) => request.startsWith("GET /")));
  assert.deepEqual(mock.prompts, []);
});

test("config is validated once at load", () => {
  assert.throws(() => loadConfig({ ...env, YNAB_ACCESS_TOKEN: "" }));
  assert.throws(() => loadConfig({ ...env, YNAB_EQ_CUTOFF_DATE: undefined }), /YNAB_EQ_CUTOFF_DATE/);
  assert.throws(
    () =>
      loadConfig({
        ...env,
        YNAB_ACCOUNT_MAP: JSON.stringify({ bmo: { [source]: "target", [otherSource]: "target" } }),
      }),
    /names a YNAB account twice/,
  );
  // Cutoffs are only needed for banks that are mapped.
  const bmoOnly = loadConfig({
    ...env,
    YNAB_EQ_CUTOFF_DATE: undefined,
    YNAB_ACCOUNT_MAP: JSON.stringify({ bmo: { [source]: "target", [otherSource]: null } }),
  });
  assert.equal(bmoOnly.banks.bmo?.cutoffDate, undefined);
  assert.deepEqual(loadConfig({ ...env, PAYMENT_PROCESSORS: " Square, Toast ,," }).paymentProcessors, ["Square", "Toast"]);
});

test("a bank without an account map is rejected before any request", async (t) => {
  const mock = setup(t);
  await assert.rejects(importSyncResult(loadConfig(env), "rogers-bank", posted), /No YNAB account map/);
  assert.deepEqual(mock.requests, []);
});

test("the account map fails closed on a missing YNAB account", async (t) => {
  const mock = setup(t);
  mock.accounts = [{ ...account, id: "wrong" }];
  const config = loadConfig(env);
  await assert.rejects(importSyncResult(config, "bmo", posted), /open YNAB account/);
  await assert.rejects(createPendingTransaction(config, purchase), /Pending transaction account/);
  await assert.rejects(
    createPendingTransaction(config, { ...purchase, accountId: "unmapped" }),
    /not mapped/,
  );
  assert.deepEqual(mock.writes, []);
});

test("rows on or before a bank's cutoff are not imported, other banks have none", async (t) => {
  const mock = setup(t);
  const snapshot = (importDate: string) =>
    syncResultSchema.parse({
      kind: "posted",
      accounts: [{ id: source, transactions: [{ ...row, importId: "ID:" + importDate, date: importDate }] }],
    });
  const config = loadConfig(withoutModel);
  for (const bank of ["eq-bank", "tangerine", "amex"] as const) {
    mock.writes.length = 0;
    await importSyncResult(config, bank, snapshot(date));
    assert.equal(mock.writes.length, 0);
    await importSyncResult(config, bank, snapshot("2026-11-23"));
    assert.deepEqual(mock.writes.map((tx) => tx.date), ["2026-11-23"]);
  }
  await importSyncResult(config, "bmo", snapshot(date));
  assert.equal(mock.writes.at(-1)?.date, date);
});

test("imports dedupe against YNAB history, deleted rows included", async (t) => {
  const mock = setup(t);
  mock.importIds = [row.importId];
  await importSyncResult(loadConfig(env), "bmo", posted);
  assert.deepEqual(mock.writes, []);
  assert.deepEqual(mock.prompts, []);
});

test("new imports are named by the model and posted cleared and unapproved", async (t) => {
  const mock = setup(t);
  await importSyncResult(loadConfig({ ...env, PAYMENT_PROCESSORS: "Square" }), "bmo", posted);
  assert.deepEqual(mock.writes, [
    {
      account_id: "target",
      date,
      import_id: row.importId,
      amount: -900,
      payee_name: "Market",
      approved: false,
      cleared: "cleared",
    },
  ]);
  const [prompt] = mock.prompts;
  assert.equal(prompt?.instructions?.toString().split("\n\n")[0], "Payees:\n* Market");
  assert.deepEqual(JSON.parse(String(prompt?.input)), ["MARKET 309"]);
  assert.deepEqual(mock.requests, [
    "GET /accounts",
    "GET /transactions?last_knowledge_of_server=0",
    "GET /payees",
    "POST /v1/responses",
    "POST /transactions",
  ]);
});

test("without a model, or when it fails, imports keep the bank's description", async (t) => {
  const mock = setup(t);
  await importSyncResult(loadConfig(withoutModel), "bmo", posted);
  assert.deepEqual(mock.prompts, []);
  mock.modelAnswer = () => new Response(null, { status: 500 });
  await importSyncResult(loadConfig(env), "bmo", posted);
  assert.equal(mock.prompts.length, 1);
  assert.deepEqual(mock.writes.map((tx) => tx.payee_name), [row.description, row.description]);
});

test("a pending transaction uses the matched payee and returns it with the account's name", async (t) => {
  const mock = setup(t);
  const reply = await createPendingTransaction(loadConfig(env), { ...purchase, merchant: row.description });
  assert.deepEqual(reply, { payeeName: "Market", accountName: "Rogers World Elite Mastercard" });
  assert.deepEqual(mock.writes, [
    { account_id: "target", date, amount: -900, approved: false, cleared: "uncleared", payee_name: "Market" },
  ]);
});

test("a pending transaction keeps the merchant when matching fails", async (t) => {
  const mock = setup(t);
  mock.modelAnswer = () => Response.json({ output: [] });
  const { payeeName } = await createPendingTransaction(loadConfig(env), { ...purchase, merchant: row.description });
  assert.equal(payeeName, row.description);
  assert.equal(mock.writes[0]?.payee_name, row.description);
});

test("an amount-only pending transaction has no import ID or payee and is posted once", async (t) => {
  const mock = setup(t);
  mock.create = async () => {
    throw new Error("connection lost");
  };
  const eqPurchase = { ...purchase, bank: "eq-bank" as const };
  await assert.rejects(createPendingTransaction(loadConfig(env), eqPurchase), /connection lost/);
  assert.deepEqual(mock.writes, [{ account_id: "target", date, amount: -900, approved: false, cleared: "uncleared" }]);
  assert.deepEqual(mock.requests, ["GET /accounts", "POST /transactions"]);
});

test("an amount-only pending transaction returns no payee name", async (t) => {
  setup(t);
  assert.deepEqual(await createPendingTransaction(loadConfig(env), purchase), {
    payeeName: null,
    accountName: "Rogers World Elite Mastercard",
  });
});

test("a duplicate import acknowledgement is success, an empty one fails", async (t) => {
  const mock = setup(t);
  const config = loadConfig(withoutModel);
  mock.create = async () => Response.json({ data: { transaction_ids: [], duplicate_import_ids: [row.importId] } });
  await importSyncResult(config, "bmo", posted);
  mock.create = async () => Response.json({ data: { transaction_ids: [], duplicate_import_ids: [] } });
  await assert.rejects(importSyncResult(config, "bmo", posted), /did not create/);
  mock.create = async () => Response.json({ data: { transactions: [{ id: "created" }] } });
  await assert.rejects(importSyncResult(config, "bmo", posted));
});

test("YNAB 4xx, 5xx and 429 replies all fail the import after one attempt", async (t) => {
  const mock = setup(t);
  const config = loadConfig(withoutModel);
  for (const status of [400, 429, 503]) {
    mock.writes.length = 0;
    mock.create = async () => new Response(null, { status });
    await assert.rejects(importSyncResult(config, "bmo", posted), new RegExp("HTTP " + status));
    assert.equal(mock.writes.length, 1);
  }
});

test("a failed history read fails the import before any write", async (t) => {
  const mock = setup(t);
  mock.historyStatus = 500;
  await assert.rejects(importSyncResult(loadConfig(env), "bmo", posted));
  assert.deepEqual(mock.writes, []);
});

test("balance adjustment posts the reconciled difference and reruns recompute it", async (t) => {
  const mock = setup(t);
  const config = loadConfig(env);
  mock.balance = 200;
  await importSyncResult(config, "questrade", balances);
  const { date: valuationDate, ...adjustment } = mock.writes[0] ?? {};
  assert.match(String(valuationDate), /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(adjustment, {
    account_id: "target",
    amount: 550,
    payee_id: "adjust",
    cleared: "reconciled",
    approved: true,
  });
  await importSyncResult(config, "questrade", balances);
  assert.equal(mock.writes.length, 1);
  mock.balance = 1200;
  await importSyncResult(config, "questrade", balances);
  assert.deepEqual(mock.writes.map((tx) => tx.amount), [550, -450]);
  assert.deepEqual(mock.prompts, []);
});

test("a rejected adjustment is recomputed from the current balance on the next run", async (t) => {
  const mock = setup(t);
  const config = loadConfig(env);
  const confirm = mock.create;
  mock.create = async () => new Response(null, { status: 429 });
  await assert.rejects(importSyncResult(config, "questrade", balances), /HTTP 429/);
  mock.create = confirm;
  mock.balance = 700;
  await importSyncResult(config, "questrade", balances);
  assert.deepEqual(mock.writes.map((tx) => tx.amount), [250, 50]);
});
