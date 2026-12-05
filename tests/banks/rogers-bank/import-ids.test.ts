// Golden import IDs: these must never change.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  readAccounts as readRogers,
} from "../../../src/banks/rogers-bank/RogersBank.ts";

// Expected values were produced by the pre-rewrite importer; changing any of them
// changes the import IDs YNAB already holds.

test("Rogers numbers repeated amount and date pairs in the order read", () => {
  const rogersAccount = accountId("1111222233334444");
  const snapshot = readRogers(
    { accountDetail: { accountId: "1111222233334444" } },
    {
      activitySummary: {
        totalCount: 4,
        hasError: false,
        activities: [
          {
            date: "2026-10-01",
            postedDate: "2026-10-02",
            merchant: { name: "Store" },
            amount: { value: "12.34" },
          },
          {
            date: "2026-10-01",
            postedDate: "2026-10-03",
            merchant: { name: "Store" },
            amount: { value: "12.34" },
          },
          {
            date: "2026-10-03",
            postedDate: "2026-10-04",
            merchant: { name: "Refund" },
            amount: { value: "-5.00" },
          },
          {
            date: "2026-10-05",
            merchant: { name: "Pending" },
            amount: { value: "1.00" },
          },
        ],
      },
    },
    rogersAccount,
  );
  assert.deepEqual(
    snapshot.accounts[0]!.transactions.map((row) => row.importId),
    [
      "YNAB:-12340:2026-10-01:1",
      "YNAB:-12340:2026-10-01:2",
      "YNAB:5000:2026-10-04:1",
    ],
  );
});
