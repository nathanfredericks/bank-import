// Golden sync results from raw bank responses.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  questradeSyncResult,
  readFixture,
  syncProblem,
} from "../../helpers/banks.ts";

// Golden: raw Questrade API responses → the full sync result sent to YNAB import.
// Equity is rounded with Math.round(dollars * 1000); JSON serializes -0 as 0.
const tfsa = accountId("51234567");
const margin = accountId("51234568");
const accountMap = { [tfsa]: "51234567", [margin]: "51234568" };
const expected = JSON.parse(readFixture("banks/questrade/sync-result.json"));

function sync(accounts = readFixture("banks/questrade/accounts.json")) {
  return questradeSyncResult({
    accountMap,
    accountIds: [tfsa, margin],
    token: readFixture("banks/questrade/token.json"),
    accounts,
    balances: {
      "51234567": readFixture("banks/questrade/balances-51234567.json"),
      "51234568": readFixture("banks/questrade/balances-51234568.json"),
    },
  });
}

test("Questrade CAD equity becomes the expected sync result", async () => {
  assert.deepEqual(await sync(), expected);
});

test("a Questrade account list without a linked account is incomplete", async () => {
  const accounts = readFixture("banks/questrade/accounts.json").replace(
    '"number":"51234568"',
    '"number":"59999999"',
  );
  assert.equal(await syncProblem(() => sync(accounts)), "incomplete");
});
