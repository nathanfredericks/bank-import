// Golden sync results from raw bank responses.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  readFixture,
  syncProblem,
  tangerineSyncResult,
} from "../../helpers/banks.ts";

// Golden: raw Tangerine responses → the full sync result sent to YNAB import.
// Page 1 holds a split: the parent is imported at its original amount, the child is skipped.
const expected = JSON.parse(readFixture("banks/tangerine/sync-result.json"));

function sync(pageOne = readFixture("banks/tangerine/activity-page-1.json")) {
  return tangerineSyncResult({
    accountIds: [accountId("4001234567"), accountId("3009876543")],
    accounts: readFixture("banks/tangerine/accounts.json"),
    activityPages: [pageOne, readFixture("banks/tangerine/activity-page-2.json")],
    start: "2026-11-01",
    end: "2026-11-26",
  });
}

test("Tangerine activity pages become the expected sync result", () => {
  assert.deepEqual(sync(), expected);
});

test("a Tangerine split whose parts don't add up is incomplete", async () => {
  const page = readFixture("banks/tangerine/activity-page-1.json").replace(
    '"amount":-40.00',
    '"amount":-39.99',
  );
  assert.equal(await syncProblem(() => sync(page)), "incomplete");
});

test("Tangerine activity short of its total count is incomplete", async () => {
  const page = readFixture("banks/tangerine/activity-page-1.json").replaceAll(
    '"totalCount":7',
    '"totalCount":8',
  );
  assert.equal(await syncProblem(() => sync(page)), "incomplete");
});
