// Golden import IDs: these must never change.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId, hashedImportId } from "../../../src/banks/Bank.ts";

// Expected values were produced by the pre-rewrite importer; changing any of them
// changes the import IDs YNAB already holds.
const account = accountId("1234567890");

test("Amex IDs hash the account and the bank's identifier", () => {
  assert.equal(
    hashedImportId("AMX", account, "AMX-IDENT-1"),
    "AMX:1a882220932e95b66ffb6dc7caf8c8ba",
  );
});
