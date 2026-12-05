// Golden sync results from raw bank responses.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  nbdbSyncResult,
  readFixture,
  syncProblem,
} from "../../helpers/banks.ts";

// Golden: the raw NBDB portfolio summary → the full sync result sent to YNAB import.
// Balances are rounded with Math.round(dollars * 1000); JSON serializes -0 as 0.
const accounts = ["5ABC12", "5ABC13", "5ABC14", "5ABC15", "5ABC16"];
const expected = JSON.parse(readFixture("banks/nbdb/sync-result.json"));

test("NBDB portfolio balances become the expected sync result", () => {
  assert.deepEqual(
    nbdbSyncResult({
      accountIds: accounts.map(accountId),
      portfolioSummary: readFixture("banks/nbdb/portfolio-summary.json"),
    }),
    expected,
  );
});

test("an NBDB portfolio without every linked account is incomplete", async () => {
  assert.equal(
    await syncProblem(() =>
      nbdbSyncResult({
        accountIds: [...accounts, "5ABC99"].map(accountId),
        portfolioSummary: readFixture("banks/nbdb/portfolio-summary.json"),
      }),
    ),
    "incomplete",
  );
});
