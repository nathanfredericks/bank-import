// Golden import IDs: these must never change.
import assert from "node:assert/strict";
import test from "node:test";
import {
  transactions as bmoTransactions,
} from "../../../src/banks/bmo/BMO.ts";

// Expected values were produced by the pre-rewrite importer; changing any of them
// changes the import IDs YNAB already holds.

test("BMO numbers repeated amount and date pairs after sorting newest first", () => {
  const rows = bmoTransactions(
    [
      { date: "2026-10-05", amountMilliunits: -1000, description: "A" },
      { date: "2026-10-05", amountMilliunits: -1000, description: "B" },
      { date: "2026-10-04", amountMilliunits: -1000, description: "C" },
      { date: "2026-10-05", amountMilliunits: 2500, description: "D" },
      { date: "2026-09-01", amountMilliunits: -1000, description: "outside" },
    ],
    "2026-10-01",
    "2026-10-31",
  );
  assert.deepEqual(
    rows.map((row) => row.importId),
    [
      "YNAB:-1000:2026-10-05:1",
      "YNAB:-1000:2026-10-05:2",
      "YNAB:2500:2026-10-05:1",
      "YNAB:-1000:2026-10-04:1",
    ],
  );
});
