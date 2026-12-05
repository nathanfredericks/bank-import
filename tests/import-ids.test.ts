import assert from "node:assert/strict";
import test from "node:test";
import type { z } from "zod";
import { accountId, hashedImportId } from "../src/banks/Bank.ts";
import { transactions as bmoTransactions } from "../src/banks/bmo/BMO.ts";
import { buildSnapshot } from "../src/banks/eq-bank/EQBank.ts";
import type { cardPage } from "../src/banks/eq-bank/schemas.ts";
import { readAccounts as readRogers } from "../src/banks/rogers-bank/RogersBank.ts";

// Expected values were produced by the pre-rewrite importer; changing any of them
// changes the import IDs YNAB already holds.
const personalAccount = "1234567890";
const cardAccount = "9876543210";
const account = accountId(personalAccount);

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

test("Tangerine and Amex IDs hash the account and the bank's identifier", () => {
  assert.equal(
    hashedImportId("TNG", account, "555000111"),
    "TNG:96f6fe48bfb6c824d4686c04c615e710",
  );
  assert.equal(
    hashedImportId("AMX", account, "AMX-IDENT-1"),
    "AMX:1a882220932e95b66ffb6dc7caf8c8ba",
  );
});

type CardRow = z.input<typeof cardPage>["transactions"][number];

function cardRow(
  status: "POSTED" | "PENDING",
  transactionId?: string,
): CardRow {
  return {
    status,
    transactionId,
    bookingDateTime: "2026-10-05T10:00:00",
    transactionInformation: "COFFEE",
    chargeAmount: null,
    amount: { amount: "-4.50", currencyCd: "CAD" },
  };
}

function eqSnapshot(cardRows: CardRow[]) {
  return buildSnapshot(
    {
      startDate: "2026-10-01",
      endDate: "2026-10-31",
      personal: {
        accountNumber: personalAccount,
        transactions: [
          {
            TransactionId: "tx-personal-1",
            Amount: { Amount: 1000, Currency: "CAD" },
            CreditDebitIndicator: "Credit",
            Status: "Booked",
            BookingDateTime: "2026-10-05",
            TransactionInformation: "Deposit",
          },
        ],
      },
      card: {
        accountNumber: cardAccount,
        pages: [{ page: 1, pageCount: 1, transactions: cardRows }],
      },
    },
    [account, accountId(cardAccount)],
  );
}

test("EQ personal IDs hash the transaction id", () => {
  assert.equal(
    eqSnapshot([]).accounts[0]!.transactions[0]!.importId,
    "EQ:51c3fcb4fa89fdbe0ed1013266a67bee",
  );
});

test("EQ card IDs use the bank's id, else a content hash numbered across pending and posted rows", () => {
  const rows = [
    cardRow("PENDING"),
    cardRow("POSTED"),
    cardRow("POSTED"),
    cardRow("POSTED", "card-tx-1"),
    { ...cardRow("POSTED"), transactionInformation: "LINE BREAK END" },
    {
      ...cardRow("POSTED"),
      transactionInformation: "FEE",
      chargeAmount: { amount: "1.00", currencyCd: null },
    },
    { ...cardRow("PENDING"), bookingDateTime: "2026-09-01T10:00:00" },
    { ...cardRow("POSTED"), bookingDateTime: "2026-09-01T10:00:00" },
  ];
  assert.deepEqual(
    eqSnapshot(rows).accounts[1]!.transactions.map((row) => row.importId),
    [
      "EQ:97c7de920029794847efb32d7c13afe2",
      "EQ:cbdfea04e23983bdd98c5432051e2d3f",
      "EQ:bd4a4de256c6abfaf9cce095f9099801",
      "EQ:df64ba0e80af481e9ecfc6349a9b760c",
      "EQ:ee7abd2b732570d630374884d1d0f641",
    ],
  );
});
