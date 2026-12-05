// Golden sync results from raw bank responses.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  bmoSyncResult,
  readFixture,
  syncProblem,
} from "../../helpers/banks.ts";

// Golden: raw BMO responses → the full sync result sent to YNAB import.
const chequing = accountId("0123 4567-890");
const card = accountId("5191 2300 1234 5678");
const expected = JSON.parse(readFixture("banks/bmo/sync-result.json"));

function sync(overrides: { summary?: string; card?: string } = {}) {
  return bmoSyncResult({
    accountIds: [chequing, card],
    summary: overrides.summary ?? readFixture("banks/bmo/summary.json"),
    activity: {
      [chequing]: readFixture("banks/bmo/chequing-activity.json"),
      [card]: overrides.card ?? readFixture("banks/bmo/card-activity.json"),
    },
    fromDate: "2026-08-28",
    toDate: "2026-11-26",
  });
}

test("BMO bank and card activity become the expected sync result", () => {
  assert.deepEqual(sync(), expected);
});

test("BMO card amounts sent as JSON numbers keep the digits as written", () => {
  const result = sync() as typeof expected;
  const amounts = result.accounts[1].transactions.map(
    (row: { amountMilliunits: number }) => row.amountMilliunits,
  );
  // 12.30, 12.3, 1.005 and 0.29 arrive as JSON numbers.
  assert.deepEqual(amounts.slice(1, 5), [-12300, -12300, -1005, -290]);
});

test("BMO's initCDBSession summary links the same accounts as getMySummary", () => {
  assert.deepEqual(
    sync({ summary: readFixture("banks/bmo/summary-init-cdb-session.json") }),
    expected,
  );
});

test("BMO card activity for another card number is incomplete", async () => {
  const other = readFixture("banks/bmo/card-activity.json").replace(
    "5191-2300-1234-5678",
    "5191-2300-1234-0000",
  );
  assert.equal(await syncProblem(() => sync({ card: other })), "incomplete");
});
