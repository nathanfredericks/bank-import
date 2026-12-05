// Golden sync results from raw bank responses.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  amexSyncResult,
  readFixture,
  syncProblem,
} from "../../helpers/banks.ts";

// Golden: the Amex dashboard HTML (Transit-encoded initial state) and activity
// responses → the full sync result sent to YNAB import.
const expected = JSON.parse(readFixture("banks/amex/sync-result.json"));

function sync(
  dashboardHtml = readFixture("banks/amex/dashboard.html"),
  firstCard = readFixture("banks/amex/activity-AMEXKEY0001.json"),
) {
  return amexSyncResult({
    accountIds: [accountId("AMEXKEY0001"), accountId("AMEXKEY0002")],
    dashboardHtml,
    activityPages: {
      AMEXKEY0001: [firstCard],
      AMEXKEY0002: [readFixture("banks/amex/activity-AMEXKEY0002.json")],
    },
    start: "2026-11-01",
    end: "2026-11-26",
  });
}

test("Amex dashboard state and activity become the expected sync result", () => {
  assert.deepEqual(sync(), expected);
});

test("an Amex dashboard without its initial state is an unexpected page", async () => {
  const html = readFixture("banks/amex/dashboard.html").replace(
    'id="initial-state"',
    'id="other-state"',
  );
  assert.equal(await syncProblem(() => sync(html)), "unavailable");
});

test("Amex activity short of its total count is incomplete", async () => {
  const activity = readFixture("banks/amex/activity-AMEXKEY0001.json").replace(
    '"totalTransactionCount":5',
    '"totalTransactionCount":6',
  );
  assert.equal(await syncProblem(() => sync(undefined, activity)), "incomplete");
});
