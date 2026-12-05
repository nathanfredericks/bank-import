// Golden sync results from raw bank responses.
import assert from "node:assert/strict";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import {
  eqBankSyncResult,
  readFixture,
  syncProblem,
} from "../../helpers/banks.ts";

// Golden: raw EQ Bank responses → the full sync result sent to YNAB import.
// The fixtures include lone surrogates ("\ud800") and U+2028/U+2029, which feed the import-ID hashes.
const expected = JSON.parse(readFixture("banks/eq-bank/sync-result.json"));

function sync(cardHistoryPages = [
  readFixture("banks/eq-bank/card-history-page-1.json"),
  readFixture("banks/eq-bank/card-history-page-2.json"),
]) {
  return eqBankSyncResult({
    accountIds: [accountId("200012345"), accountId("300098765")],
    accounts: readFixture("banks/eq-bank/accounts.json"),
    personalTransactions: readFixture("banks/eq-bank/personal-transactions.json"),
    cardHistoryPages,
    startDate: "2026-08-28",
    endDate: "2026-11-26",
  });
}

test("EQ Bank personal and card history become the expected sync result", () => {
  assert.deepEqual(sync(), expected);
});

test("EQ Bank card history missing a page is incomplete", async () => {
  assert.equal(
    await syncProblem(() =>
      sync([readFixture("banks/eq-bank/card-history-page-1.json")]),
    ),
    "incomplete",
  );
});
