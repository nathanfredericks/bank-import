// Tests for the balance adjustments that reconcile YNAB with the bank's balances.
import assert from "node:assert/strict";
import test from "node:test";
import { syncResultSchema } from "../../src/shared/sync-result.ts";
import { matchAccounts } from "../../src/ynab/accounts.ts";
import type { Account, Payee } from "../../src/ynab/api.ts";
import { balanceAdjustments } from "../../src/ynab/reconcile.ts";
import nbdbRef from "../fixtures/ynab-nbdb-reference.json" with { type: "json" };
import nbdbSnapshot from "../fixtures/ynab-nbdb-snapshot.json" with { type: "json" };

function adjustments(
  snapshot: unknown,
  overrides: { accounts?: Account[]; accountMap?: Record<string, string | null>; payees?: Payee[] } = {},
) {
  const parsed = syncResultSchema.parse(snapshot);
  if (parsed.kind !== "balances") throw new Error("expected a balance sync result");
  const matched = matchAccounts(
    parsed.accounts,
    overrides.accountMap ?? nbdbRef.accountMap,
    overrides.accounts ?? nbdbRef.accounts,
  );
  return balanceAdjustments(matched, overrides.payees ?? nbdbRef.payees, nbdbRef.adjustmentPayeeId, nbdbRef.date);
}

test("proposes signed deltas on the given date, skipping excluded accounts", () => {
  assert.deepEqual(
    adjustments(nbdbSnapshot),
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

test("the account map order does not matter", () => {
  const reversed = Object.fromEntries(Object.entries(nbdbRef.accountMap).toReversed());
  assert.deepEqual(adjustments(nbdbSnapshot, { accountMap: reversed }), adjustments(nbdbSnapshot));
});

test("a missing, extra or repeated account is refused", () => {
  const included = nbdbSnapshot.accounts.slice(0, -1);
  const unexpected = { id: "291089cb-37d6-5e8c-8326-448cd9fc6f18", balanceMilliunits: 0 };
  for (const accounts of [included, [...included, included[0]], [...nbdbSnapshot.accounts, unexpected]]) {
    assert.throws(() => adjustments({ ...nbdbSnapshot, accounts }), /expected bank account/);
  }
});

test("each included account needs an open YNAB account", () => {
  const [first, ...rest] = nbdbRef.accounts;
  for (const accounts of [[{ ...first!, closed: true }, ...rest], [{ ...first!, deleted: true }, ...rest], rest]) {
    assert.throws(() => adjustments(nbdbSnapshot, { accounts }), /open YNAB account/);
  }
});

test("checks the adjustment payee even when no adjustments are needed", () => {
  const allExcluded = Object.fromEntries(Object.keys(nbdbRef.accountMap).map((id) => [id, null]));
  assert.deepEqual(adjustments(nbdbSnapshot, { accountMap: allExcluded }), []);
  const payee = nbdbRef.payees[0]!;
  for (const payees of [
    [],
    [{ ...payee, id: "other" }],
    [{ ...payee, deleted: true }],
    [{ ...payee, transfer_account_id: "transfer-target" }],
  ]) {
    assert.throws(() => adjustments(nbdbSnapshot, { accountMap: allExcluded, payees }), /Invalid adjustment payee/);
  }
});

test("balances must be whole milliunits", () => {
  const [first, ...rest] = nbdbSnapshot.accounts;
  for (const balanceMilliunits of [1.01, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => adjustments({ ...nbdbSnapshot, accounts: [{ ...first!, balanceMilliunits }, ...rest] }));
  }
});

test("proposes nothing for accounts that already match", () => {
  const accounts = nbdbRef.accounts.map((account) => ({ ...account, balance: 0 }));
  const snapshot = {
    ...nbdbSnapshot,
    accounts: nbdbSnapshot.accounts.map((account) => ({ ...account, balanceMilliunits: 0 })),
  };
  assert.deepEqual(adjustments(snapshot, { accounts }), []);
});
