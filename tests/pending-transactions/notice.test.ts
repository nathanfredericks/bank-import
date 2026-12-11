// Tests for the purchase notice: "$12.34 at Tim Hortons was approved on your Rogers World Elite Mastercard."
import assert from "node:assert/strict";
import { test } from "node:test";
import { purchaseNotice } from "../../src/pending-transactions/notice.ts";
import type { PendingTransaction } from "../../src/shared/sync-result.ts";

const purchase: PendingTransaction = {
  messageId: "alert-1@rogers.example",
  bank: "rogers-bank",
  accountId: "ynab-rogers",
  date: "2026-12-10",
  amountMilliunits: -12340,
  merchant: "TIM HORTONS #1234",
};

test("names the matched payee and the YNAB account, with the cash register sound", () => {
  const notice = purchaseNotice(purchase, {
    payeeName: "Tim Hortons",
    accountName: "Rogers World Elite Mastercard",
  });
  assert.deepEqual(notice, {
    title: "Transaction Approved",
    message: "$12.34 at Tim Hortons was approved on your Rogers World Elite Mastercard.",
    priority: 1,
    sound: "cashregister",
    url: "ynab://",
    urlTitle: "Open YNAB",
  });
});

test("an alert with no merchant gives the amount only", () => {
  const { merchant: _, ...amountOnly } = purchase;
  const notice = purchaseNotice(
    { ...amountOnly, bank: "eq-bank" },
    { payeeName: null, accountName: "EQ Bank Card" },
  );
  assert.equal(notice.message, "$12.34 was approved on your EQ Bank Card.");
});

test("without a reply from YNAB import, the alert's merchant and the bank's card are used", () => {
  const notice = purchaseNotice({ ...purchase, amountMilliunits: -1234560 }, undefined);
  assert.equal(notice.message, "$1,234.56 at TIM HORTONS #1234 was approved on your Rogers Bank card.");
});
