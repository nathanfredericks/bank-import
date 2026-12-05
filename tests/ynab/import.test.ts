// Tests for previewing and importing sync results into YNAB, with fake YNAB responses.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  loadConfig,
  previewSnapshot,
  writePending,
  writeSnapshot,
} from "../../src/ynab/import.ts";

const source = "734d5360-4ba4-57e9-ab13-4581a4480d71";
const otherSource = "e00dda17-ab80-5937-b57b-35ef75e6af0c";
const date = "2026-11-22";
const account = { id: "target", balance: 500, closed: false, deleted: false };
const payees = [
  { id: "market", name: "Market", transfer_account_id: null, deleted: false },
  {
    id: "adjust",
    name: "Adjustment",
    transfer_account_id: null,
    deleted: false,
  },
  { id: "closed", name: "Market", transfer_account_id: null, deleted: true },
  {
    id: "transfer",
    name: "Market",
    transfer_account_id: "other",
    deleted: false,
  },
];
const row = {
  amountMilliunits: -900,
  importId: "YNAB:-900:" + date + ":1",
  date,
  description: "MARKET 309",
};
const history = {
  account_id: "target",
  import_id: null,
  approved: true,
  deleted: false,
  payee_id: "market",
  import_payee_name_original: row.description,
  import_payee_name: null,
  transfer_account_id: null,
};
const posted = {
  kind: "posted",
  accounts: [{ id: source, transactions: [row] }],
};
const balances = {
  kind: "balances",
  accounts: [{ id: source, balanceMilliunits: 750 }],
};
const purchase = {
  bank: "bmo",
  accountId: "target",
  date,
  amountMilliunits: -900,
  messageId: "receipt@bank",
};
const env = {
  YNAB_WRITE_ENABLED: "true",
  YNAB_BUDGET_ID: "budget",
  YNAB_ACCESS_TOKEN: "fixture",
  YNAB_ADJUSTMENT_PAYEE_ID: "adjust",
  YNAB_EQ_CUTOFF_DATE: date,
  YNAB_TANGERINE_CUTOFF_DATE: date,
  YNAB_AMEX_CUTOFF_DATE: date,
  OPENAI_BASE_URL: "https://model.invalid/v1",
  OPENAI_MODEL: "fixture",
  OPENAI_API_KEY: "fixture",
  YNAB_ACCOUNT_MAP: JSON.stringify(
    Object.fromEntries(
      ["bmo", "nbdb", "questrade", "eq-bank", "tangerine", "amex"].map(
        (bank) => [bank, { [source]: "target" }],
      ),
    ),
  ),
};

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
    rows: [] as (typeof history)[],
    accounts: [account],
    decision: '{"index":0}',
    historyStatus: 200,
    create: async (tx: Body): Promise<Response> => {
      mock.balance += Number(tx.amount);
      return Response.json({
        data: { transaction_ids: ["created"], duplicate_import_ids: [] },
      });
    },
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: URL | string, init: RequestInit) => {
      const url = new URL(input);
      const path =
        url.pathname.replace(/^\/v1\/budgets\/budget/, "") + url.search;
      requests.push(init.method + " " + path);
      if (url.hostname === "model.invalid" && path === "/v1/responses") {
        prompts.push(JSON.parse(String(init.body)));
        return Response.json({
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: mock.decision }],
            },
          ],
        });
      }
      assert.equal(url.hostname, "api.youneedabudget.com");
      if (init.method === "POST") {
        assert.equal(path, "/transactions");
        const tx = JSON.parse(String(init.body)).transactions[0];
        writes.push(tx);
        return mock.create(tx);
      }
      if (path === "/accounts") {
        const accounts = mock.accounts.map((a) => ({
          ...a,
          balance: mock.balance,
        }));
        return Response.json({ data: { accounts } });
      }
      if (path === "/transactions?last_knowledge_of_server=0") {
        if (mock.historyStatus !== 200)
          return new Response(null, { status: mock.historyStatus });
        return Response.json({ data: { transactions: mock.rows } });
      }
      if (path === "/payees") return Response.json({ data: { payees } });
      throw new Error("Unexpected mock route " + path);
    },
  );
  return mock;
}

test("preview only reads and reports the proposal count", async (t) => {
  const mock = setup(t);
  const config = loadConfig(env);
  assert.deepEqual(await previewSnapshot(config, "bmo", posted), {
    proposed: 1,
  });
  assert.deepEqual(await previewSnapshot(config, "questrade", balances), {
    proposed: 1,
  });
  await assert.rejects(
    previewSnapshot(config, "bmo", { ...posted, accounts: [] }),
    /expected bank account/,
  );
  assert(mock.requests.every((path) => path.startsWith("GET ")));
});

test("config is validated once at load", () => {
  assert.throws(() => loadConfig({ ...env, YNAB_ACCESS_TOKEN: "" }));
  assert.throws(() => loadConfig({ ...env, YNAB_EQ_CUTOFF_DATE: undefined }));
  assert.throws(() =>
    loadConfig({
      ...env,
      YNAB_ACCOUNT_MAP: JSON.stringify({
        bmo: { [source]: "target", [otherSource]: "target" },
      }),
    }),
  );
});

test("a bank without an account map is rejected before any request", async (t) => {
  const mock = setup(t);
  await assert.rejects(
    writeSnapshot(loadConfig(env), "rogers-bank", posted),
    /No YNAB account map/,
  );
  assert.deepEqual(mock.requests, []);
});

test("the explicit account map fails closed on a missing target", async (t) => {
  const mock = setup(t);
  mock.accounts = [{ ...account, id: "wrong" }];
  const config = loadConfig(env);
  await assert.rejects(writeSnapshot(config, "bmo", posted), /distinct YNAB/);
  await assert.rejects(writePending(config, purchase), /Invalid pending/);
  assert.deepEqual(mock.writes, []);
});

test("rows on or before a bank's cutoff are not imported, other banks have none", async (t) => {
  const mock = setup(t);
  const snapshot = (importDate: string) => ({
    kind: "posted",
    accounts: [
      {
        id: source,
        transactions: [
          { ...row, importId: "ID:" + importDate, date: importDate },
        ],
      },
    ],
  });
  const config = loadConfig(env);
  for (const bank of ["eq-bank", "tangerine", "amex"] as const) {
    mock.writes.length = 0;
    await writeSnapshot(config, bank, snapshot(date));
    assert.equal(mock.writes.length, 0);
    await writeSnapshot(config, bank, snapshot("2026-11-23"));
    assert.deepEqual(
      mock.writes.map((tx) => tx.date),
      ["2026-11-23"],
    );
  }
  await writeSnapshot(config, "bmo", snapshot(date));
  assert.equal(mock.writes.at(-1)?.date, date);
});

test("approved descriptor match enriches only payee on a BMO import", async (t) => {
  const mock = setup(t);
  mock.rows = [history];
  await writeSnapshot(loadConfig(env), "bmo", posted);
  assert.deepEqual(mock.writes, [
    {
      account_id: "target",
      date,
      import_id: row.importId,
      amount: -900,
      payee_id: "market",
      approved: false,
      cleared: "cleared",
    },
  ]);
  assert.deepEqual(mock.prompts, []);
});

test("model chooses an eligible payee only, invalid selections keep the descriptor", async (t) => {
  const mock = setup(t);
  mock.rows = [{ ...history, approved: false }];
  const config = loadConfig(env);
  const base = {
    account_id: "target",
    date,
    amount: -900,
    approved: false,
    cleared: "uncleared",
  };
  await writePending(config, { ...purchase, descriptor: row.description });
  assert.deepEqual(mock.writes[0], { ...base, payee_id: "market" });
  assert.deepEqual(JSON.parse(String(mock.prompts[0]?.input)), {
    descriptor: row.description,
    candidates: ["Market"],
  });
  for (const decision of [
    '{"index":1}',
    '{"index":0,"category_id":"other"}',
    "invalid",
  ]) {
    mock.decision = decision;
    await writePending(config, { ...purchase, descriptor: row.description });
    assert.deepEqual(mock.writes.at(-1), {
      ...base,
      payee_name: row.description,
    });
  }
});

test("amount-only pending has no import identity or enrichment and is posted once", async (t) => {
  const mock = setup(t);
  mock.create = async () => {
    throw new Error("connection lost");
  };
  const eqPurchase = { ...purchase, bank: "eq-bank" };
  await assert.rejects(
    writePending(loadConfig(env), eqPurchase),
    /connection lost/,
  );
  assert.deepEqual(mock.writes, [
    {
      account_id: "target",
      date,
      amount: -900,
      approved: false,
      cleared: "uncleared",
    },
  ]);
  assert.deepEqual(mock.requests, ["GET /accounts", "POST /transactions"]);
});

test("a duplicate import acknowledgement is success, an empty one fails", async (t) => {
  const mock = setup(t);
  const config = loadConfig(env);
  mock.create = async () =>
    Response.json({
      data: { transaction_ids: [], duplicate_import_ids: [row.importId] },
    });
  await writeSnapshot(config, "bmo", posted);
  mock.create = async () =>
    Response.json({ data: { transaction_ids: [], duplicate_import_ids: [] } });
  await assert.rejects(writeSnapshot(config, "bmo", posted), /did not create/);
  mock.create = async () =>
    Response.json({ data: { transactions: [{ id: "created" }] } });
  await assert.rejects(writeSnapshot(config, "bmo", posted));
});

test("YNAB 4xx, 5xx and 429 responses all fail the write after one attempt", async (t) => {
  const mock = setup(t);
  const config = loadConfig(env);
  for (const status of [400, 429, 503]) {
    mock.writes.length = 0;
    mock.create = async () => new Response(null, { status });
    await assert.rejects(
      writeSnapshot(config, "bmo", posted),
      new RegExp("HTTP " + status),
    );
    assert.equal(mock.writes.length, 1);
  }
});

test("a failed history read fails the write", async (t) => {
  const mock = setup(t);
  mock.historyStatus = 500;
  await assert.rejects(writeSnapshot(loadConfig(env), "bmo", posted));
  assert.deepEqual(mock.writes, []);
});

test("balance adjustment posts the reconciled difference and reruns recompute it", async (t) => {
  const mock = setup(t);
  const config = loadConfig(env);
  mock.balance = 200;
  await writeSnapshot(config, "questrade", balances);
  const { date: valuationDate, ...adjustment } = mock.writes[0] ?? {};
  assert.match(String(valuationDate), /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(adjustment, {
    account_id: "target",
    amount: 550,
    payee_id: "adjust",
    cleared: "reconciled",
    approved: true,
  });
  await writeSnapshot(config, "questrade", balances);
  assert.equal(mock.writes.length, 1);
  mock.balance = 1200;
  await writeSnapshot(config, "questrade", balances);
  assert.deepEqual(
    mock.writes.map((tx) => tx.amount),
    [550, -450],
  );
});

test("a rejected adjustment is recomputed from the current balance on the next run", async (t) => {
  const mock = setup(t);
  const config = loadConfig(env);
  const confirm = mock.create;
  mock.create = async () => new Response(null, { status: 429 });
  await assert.rejects(
    writeSnapshot(config, "questrade", balances),
    /HTTP 429/,
  );
  mock.create = confirm;
  mock.balance = 700;
  await writeSnapshot(config, "questrade", balances);
  assert.deepEqual(
    mock.writes.map((tx) => tx.amount),
    [250, 50],
  );
});
