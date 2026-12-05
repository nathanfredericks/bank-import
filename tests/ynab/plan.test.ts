// Tests for which transactions are new and the balance adjustments to post.
import assert from "node:assert/strict";
import test from "node:test";
import {
  balanceReference,
  planBalances,
  planPosted,
  postedReference,
  snapshotSchema,
} from "../../src/ynab/plan.ts";
import nbdbRef from "../fixtures/ynab-nbdb-reference.json" with { type: "json" };
import nbdbSnapshot from "../fixtures/ynab-nbdb-snapshot.json" with { type: "json" };
import rogersRef from "../fixtures/ynab-rogers-reference.json" with { type: "json" };
import rogersSnapshot from "../fixtures/ynab-rogers-snapshot.json" with { type: "json" };

const cardId = "734d5360-4ba4-57e9-ab13-4581a4480d71";
const otherId = "e00dda17-ab80-5937-b57b-35ef75e6af0c";
function posted(snapshot: unknown) {
  const parsed = snapshotSchema.parse(snapshot);
  if (parsed.kind !== "posted") throw new Error("expected a posted snapshot");
  return parsed;
}
function balances(snapshot: unknown) {
  const parsed = snapshotSchema.parse(snapshot);
  if (parsed.kind !== "balances")
    throw new Error("expected a balance snapshot");
  return parsed;
}
const plan = (snapshot: unknown, reference: unknown) =>
  planPosted(posted(snapshot), postedReference.parse(reference));
const adjustments = (snapshot: unknown, reference: unknown) =>
  planBalances(balances(snapshot), balanceReference.parse(reference));

test("posted plan skips import IDs YNAB already holds and keeps the descriptor", () => {
  assert.deepEqual(plan(rogersSnapshot, rogersRef), [
    {
      account_id: "budget-card",
      amount: -12340,
      date: "2026-10-01",
      import_id: "YNAB:-12340:2026-10-01:2",
      payee_name: "Another Store",
      cleared: "cleared",
      approved: false,
    },
  ]);
});

test("posted plan proposes each import ID once per YNAB account", () => {
  const tx = rogersSnapshot.accounts[0]!.transactions[2]!;
  const snapshot = {
    ...rogersSnapshot,
    accounts: [
      { id: cardId, transactions: [tx, tx] },
      { id: otherId, transactions: [tx, tx] },
    ],
  };
  const first = { ...rogersRef.accounts[0]!, transactions: [] };
  const reference = {
    ...rogersRef,
    expectedAccounts: [cardId, otherId],
    accountMap: { [cardId]: "budget-card", [otherId]: "other-budget" },
    accounts: [first, { ...first, id: "other-budget" }],
  };
  assert.deepEqual(
    plan(snapshot, reference).map((proposal) => proposal.account_id),
    ["budget-card", "other-budget"],
  );
});

test("posted plan skips rows on or before the cutoff date", () => {
  const withCutoff = {
    ...rogersRef,
    accounts: [{ ...rogersRef.accounts[0]!, transactions: [] }],
  };
  const dates = (cutoffDate: string) =>
    plan(rogersSnapshot, { ...withCutoff, cutoffDate }).map(
      (proposal) => proposal.date,
    );
  assert.deepEqual(dates("2026-10-01"), ["2026-10-04"]);
  assert.deepEqual(dates("2026-10-04"), []);
});

test("posted plan requires explicit YNAB history", () => {
  const accounts = [{ ...rogersRef.accounts[0]!, transactions: undefined }];
  assert.throws(() => postedReference.parse({ ...rogersRef, accounts }));
});

test("balance plan proposes signed deltas on the valuation date", () => {
  assert.deepEqual(
    adjustments(nbdbSnapshot, nbdbRef),
    [
      { account_id: "growth", amount: 501 },
      { account_id: "income", amount: -100 },
    ].map((transaction) => ({
      ...transaction,
      date: "2026-11-18",
      payee_id: "adjustment",
      cleared: "reconciled",
      approved: true,
    })),
  );
});

test("validates the entire expected set before exclusions, irrespective of order", () => {
  const included = nbdbSnapshot.accounts.slice(0, -1);
  const unexpected = {
    id: "291089cb-37d6-5e8c-8326-448cd9fc6f18",
    balanceMilliunits: 0,
  };
  for (const accounts of [
    included,
    [...included, included[0]],
    [...included, unexpected],
  ]) {
    assert.throws(
      () => adjustments({ ...nbdbSnapshot, accounts }, nbdbRef),
      /expected bank account/,
    );
  }
  for (const reference of [
    {
      ...nbdbRef,
      expectedAccounts: [
        ...nbdbRef.expectedAccounts,
        nbdbRef.expectedAccounts[0],
      ],
    },
    { ...nbdbRef, excludedAccounts: ["291089cb-37d6-5e8c-8326-448cd9fc6f18"] },
  ])
    assert.throws(() => adjustments(nbdbSnapshot, reference), /expected/);
  const reversed = {
    ...nbdbRef,
    expectedAccounts: nbdbRef.expectedAccounts.toReversed(),
  };
  assert.deepEqual(
    adjustments(nbdbSnapshot, reversed),
    adjustments(nbdbSnapshot, nbdbRef),
  );
});

test("requires a distinct open YNAB account for every included bank account", () => {
  const first = nbdbRef.accounts[0]!;
  const run = (accounts: unknown[]) =>
    adjustments(nbdbSnapshot, { ...nbdbRef, accounts });
  for (const inactive of [
    { ...first, closed: true },
    { ...first, deleted: true },
  ]) {
    assert.throws(
      () => run([inactive, ...nbdbRef.accounts.slice(1)]),
      /distinct YNAB account/,
    );
  }
  assert.throws(() => run(nbdbRef.accounts.slice(1)), /distinct YNAB account/);
  const sharedTarget = {
    ...nbdbRef.accountMap,
    "c14eb01f-5447-5380-981c-31379c6faa7a": "growth",
  };
  assert.throws(
    () => adjustments(nbdbSnapshot, { ...nbdbRef, accountMap: sharedTarget }),
    /distinct YNAB account/,
  );
});

test("checks the configured adjustment payee even when no adjustments are needed", () => {
  const reference = {
    ...nbdbRef,
    excludedAccounts: nbdbRef.expectedAccounts,
    accountMap: {},
  };
  assert.deepEqual(adjustments(nbdbSnapshot, reference), []);
  for (const payees of [
    [],
    [{ id: "other", deleted: false, transfer_account_id: null }],
    [{ id: "adjustment", deleted: true, transfer_account_id: null }],
    [
      {
        id: "adjustment",
        deleted: false,
        transfer_account_id: "transfer-target",
      },
    ],
  ]) {
    assert.throws(
      () => adjustments(nbdbSnapshot, { ...reference, payees }),
      /Invalid adjustment payee/,
    );
  }
});

test("rejects unsafe milliunits and an invalid valuation date", () => {
  assert.throws(() =>
    balanceReference.parse({ ...nbdbRef, valuationDate: "2026-02-30" }),
  );
  const [first, ...rest] = nbdbSnapshot.accounts;
  for (const balanceMilliunits of [
    1.01,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER,
  ]) {
    assert.throws(() =>
      adjustments(
        {
          ...nbdbSnapshot,
          accounts: [{ ...first!, balanceMilliunits }, ...rest],
        },
        nbdbRef,
      ),
    );
  }
});

test("requires source UUIDs even when both inputs agree and the account is excluded", () => {
  const reference = {
    ...rogersRef,
    expectedAccounts: ["card"],
    excludedAccounts: ["card"],
  };
  const snapshot = {
    kind: "posted",
    accounts: [{ id: "card", transactions: [] }],
  };
  assert.throws(() => snapshotSchema.parse(snapshot));
  assert.throws(() => postedReference.parse(reference));
});

test("balance plan proposes nothing for an account that already matches", () => {
  const accounts = nbdbRef.accounts.map((account) => ({
    ...account,
    balance: 0,
  }));
  const snapshot = {
    ...nbdbSnapshot,
    accounts: nbdbSnapshot.accounts.map((account) => ({
      ...account,
      balanceMilliunits: 0,
    })),
  };
  assert.deepEqual(adjustments(snapshot, { ...nbdbRef, accounts }), []);
});
