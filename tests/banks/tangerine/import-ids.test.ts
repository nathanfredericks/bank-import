// Golden import IDs: these must never change.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId, hashedImportId } from "../../../src/banks/Bank.ts";

// Expected values were produced by the pre-rewrite importer; changing any of them
// changes the import IDs YNAB already holds.
const account = accountId("1234567890");

test("Tangerine IDs hash the account and the bank's identifier", () => {
  assert.equal(
    hashedImportId("TNG", account, "555000111"),
    "TNG:96f6fe48bfb6c824d4686c04c615e710",
  );
});
