// Tests for matching sync-result accounts to YNAB and choosing which transactions are new.
import assert from "node:assert/strict";
import test from "node:test";
import { syncResultSchema, type TransactionsSyncResult } from "../../src/shared/sync-result.ts";
import { matchAccounts } from "../../src/ynab/accounts.ts";
import { newTransactions } from "../../src/ynab/new-transactions.ts";
import rogersRef from "../fixtures/ynab-rogers-reference.json" with { type: "json" };
import rogersSnapshot from "../fixtures/ynab-rogers-snapshot.json" with { type: "json" };

const cardId = "734d5360-4ba4-57e9-ab13-4581a4480d71";
const otherId = "e00dda17-ab80-5937-b57b-35ef75e6af0c";
const card = rogersRef.accounts[0]!;

function posted(snapshot: unknown) {
  const parsed = syncResultSchema.parse(snapshot);
  if (parsed.kind !== "posted") throw new Error("expected a posted sync result");
  return parsed;
}
const rogersImportIds = new Map(
  Object.entries(rogersRef.importIds).map(([account, ids]) => [account, new Set(ids)]),
);

function plan(
  snapshot: TransactionsSyncResult,
  reference: { accountMap: Record<string, string | null>; accounts: typeof rogersRef.accounts },
  importIds = rogersImportIds,
  cutoffDate?: string,
) {
  const matched = matchAccounts(snapshot.accounts, reference.accountMap, reference.accounts);
  return newTransactions(matched, importIds, cutoffDate);
}

test("skips import IDs YNAB already holds and keeps the description as payee name", () => {
  assert.deepEqual(plan(posted(rogersSnapshot), rogersRef), [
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

test("import IDs pass through byte for byte", () => {
  const importId = "YNAB:-100:2026-10-01:1é​";
  const snapshot = posted({
    kind: "posted",
    accounts: [{ id: cardId, transactions: [{ importId, date: "2026-10-01", amountMilliunits: -100, description: "X" }] }],
  });
  assert.equal(plan(snapshot, rogersRef, new Map())[0]?.import_id, importId);
});

test("proposes each import ID once per YNAB account", () => {
  const tx = rogersSnapshot.accounts[0]!.transactions[2]!;
  const snapshot = posted({
    kind: "posted",
    accounts: [
      { id: cardId, transactions: [tx, tx] },
      { id: otherId, transactions: [tx, tx] },
    ],
  });
  const reference = {
    accountMap: { [cardId]: "budget-card", [otherId]: "other-budget" },
    accounts: [card, { ...card, id: "other-budget" }],
  };
  assert.deepEqual(
    plan(snapshot, reference, new Map()).map((proposal) => proposal.account_id),
    ["budget-card", "other-budget"],
  );
});

test("skips rows on or before the cutoff date", () => {
  const dates = (cutoffDate: string) =>
    plan(posted(rogersSnapshot), rogersRef, new Map(), cutoffDate).map((proposal) => proposal.date);
  assert.deepEqual(dates("2026-10-01"), ["2026-10-04"]);
  assert.deepEqual(dates("2026-10-04"), []);
});

test("caps the payee name at YNAB's 200 characters", () => {
  const description = "A".repeat(250);
  const snapshot = posted({
    kind: "posted",
    accounts: [{ id: cardId, transactions: [{ importId: "x", date: "2026-10-09", amountMilliunits: -1, description }] }],
  });
  assert.equal(plan(snapshot, rogersRef, new Map())[0]?.payee_name, "A".repeat(200));
});

test("sync results need our account UUIDs", () => {
  assert.throws(() => syncResultSchema.parse({ kind: "posted", accounts: [{ id: "card", transactions: [] }] }));
});

test("the result must hold every configured account exactly once, in any order", () => {
  const accountMap = { [cardId]: "budget-card", [otherId]: null };
  const accounts = (ids: string[]) => ids.map((id) => ({ id, transactions: [] }));
  for (const ids of [[cardId], [cardId, otherId, cardId], [cardId, otherId, "291089cb-37d6-5e8c-8326-448cd9fc6f18"]]) {
    assert.throws(() => matchAccounts(accounts(ids), accountMap, [card]), /expected bank account/);
  }
  assert.deepEqual(
    matchAccounts(accounts([otherId, cardId]), accountMap, [card]).map(({ ynabAccount }) => ynabAccount.id),
    ["budget-card"],
  );
});

test("each included account needs an open, undeleted YNAB account; excluded ones need none", () => {
  const bankAccounts = [{ id: cardId, transactions: [] }];
  const accountMap = { [cardId]: "budget-card" };
  for (const ynabAccounts of [[], [{ ...card, closed: true }], [{ ...card, deleted: true }], [{ ...card, id: "wrong" }]]) {
    assert.throws(() => matchAccounts(bankAccounts, accountMap, ynabAccounts), /open YNAB account/);
  }
  assert.deepEqual(matchAccounts(bankAccounts, { [cardId]: null }, []), []);
});
