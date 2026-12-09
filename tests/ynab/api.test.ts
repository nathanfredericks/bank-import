// Tests for the YNAB HTTP client: import history and the one bulk create request.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { YnabApi, type SaveTransaction } from "../../src/ynab/api.ts";
import { installFakeFetch, type FakeResponse } from "../helpers/fake-fetch.ts";

const budget = "https://api.youneedabudget.com/v1/budgets/budget-1";
const api = new YnabApi("budget-1", "fixture-token");

function fakeYnab(t: TestContext, created: FakeResponse[], history: unknown[] = []) {
  const fake = installFakeFetch({
    routes: [
      { method: "POST", url: budget + "/transactions", responses: created },
      { url: budget + "/transactions", responses: [{ json: { data: { transactions: history } } }] },
    ],
  });
  t.after(fake.restore);
  return fake.requests;
}

const imported = (importId: string): SaveTransaction => ({
  account_id: "a",
  date: "2026-11-20",
  amount: -100,
  import_id: importId,
  payee_name: "Shop",
  cleared: "cleared",
  approved: false,
});
const unimported: SaveTransaction = { account_id: "a", date: "2026-11-20", amount: -100, cleared: "uncleared", approved: false };

test("import history covers the whole budget, deleted rows included, grouped by account", async (t) => {
  const requests = fakeYnab(t, [], [
    { account_id: "a", import_id: "one", deleted: true },
    { account_id: "a", import_id: null, deleted: false },
    { account_id: "b", import_id: "two", deleted: false },
  ]);
  assert.deepEqual(
    await api.importIds(),
    new Map([
      ["a", new Set(["one"])],
      ["b", new Set(["two"])],
    ]),
  );
  assert.equal(requests[0]?.url, budget + "/transactions?last_knowledge_of_server=0");
  assert.equal(requests[0]?.headers.authorization, "Bearer fixture-token");
});

test("every transaction goes in one bulk POST and all created is success", async (t) => {
  const requests = fakeYnab(t, [{ status: 201, respond: "ynabCreateTransactions" }]);
  const transactions = [imported("one"), imported("two"), unimported];
  await api.createTransactions(transactions);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0]!.body!), { transactions });
});

test("duplicate import IDs count as success", async (t) => {
  fakeYnab(t, [{ status: 201, respond: "ynabCreateTransactions", duplicateImportIds: ["one"] }]);
  await api.createTransactions([imported("one"), imported("two")]);
});

test("more transaction IDs than sent counts as success", async (t) => {
  fakeYnab(t, [
    { status: 201, json: { data: { transaction_ids: ["a", "b", "c"], duplicate_import_ids: [] } } },
  ]);
  await api.createTransactions([imported("one"), imported("two")]);
});

test("fewer confirmations than transactions sent fails", async (t) => {
  fakeYnab(t, [
    { status: 201, json: { data: { transaction_ids: ["x"], duplicate_import_ids: [] } } },
    // A duplicate ID that wasn't sent doesn't stand in for a row without an import ID.
    { status: 201, json: { data: { transaction_ids: [], duplicate_import_ids: ["other"] } } },
    { status: 201, json: { data: { transactions: [{ id: "x" }] } } },
  ]);
  await assert.rejects(api.createTransactions([imported("one"), imported("two")]), /did not create every transaction: 1 of 2/);
  await assert.rejects(api.createTransactions([unimported]), /did not create/);
  await assert.rejects(api.createTransactions([unimported]));
});

test("any non-2xx reply fails after one attempt", async (t) => {
  for (const status of [400, 409, 429, 500, 503]) {
    await t.test("HTTP " + status, async (t) => {
      const requests = fakeYnab(t, [{ status, json: { error: { id: String(status) } } }]);
      await assert.rejects(api.createTransactions([imported("one")]), new RegExp("HTTP " + status));
      assert.equal(requests.length, 1);
    });
  }
});
