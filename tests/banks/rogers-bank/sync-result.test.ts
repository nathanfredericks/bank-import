// Golden sync results from raw bank responses.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  readFixture,
  rogersBankSyncResult,
  syncProblem,
} from "../../helpers/banks.ts";

// Golden: raw Rogers Bank responses → the full sync result sent to YNAB import.
const card = accountId("4510123456789012");
const expected = JSON.parse(readFixture("banks/rogers-bank/sync-result.json"));

function sync(activity = readFixture("banks/rogers-bank/activity.json"), id = card) {
  return rogersBankSyncResult({
    accountId: id,
    detail: readFixture("banks/rogers-bank/detail.json"),
    activity,
  });
}

test("Rogers Bank posted activity becomes the expected sync result", () => {
  assert.deepEqual(sync(), expected);
});

test("Rogers Bank activity with a different total count is incomplete", async () => {
  const activity = readFixture("banks/rogers-bank/activity.json").replace(
    '"totalCount":7',
    '"totalCount":8',
  );
  assert.equal(await syncProblem(() => sync(activity)), "incomplete");
});

test("Rogers Bank activity for another account is incomplete", async () => {
  assert.equal(
    await syncProblem(() => sync(undefined, accountId("4510000000000000"))),
    "incomplete",
  );
});
