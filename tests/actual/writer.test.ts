import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as api from "@actual-app/api";
import { localActualClient } from "../../src/actual/client.ts";
import type { ActualConfig } from "../../src/actual/config.ts";
import { actualWriter, toCents } from "../../src/actual/writer.ts";
import type { PendingTransaction, SyncResult } from "../../src/shared/sync-result.ts";

const bankId = "b5acd234-9129-49f1-9de3-3719b9e49f6a";
const balanceBankId = "c54ed43c-1628-4277-9b27-8f900b6fe66b";
const sourceId = "c0b75191-160e-4073-b4ad-c7f85beecb28";
const balanceSourceId = "37fb2a05-04d7-43c5-9cce-bb35bcbdaea1";

test("Actual writer confirms and safely replays bank and purchase-alert changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "actual-writer-"));
  await api.init({ dataDir: dir });
  try {
    let accountId = "";
    let investmentId = "";
    let adjustmentPayeeId = "";
    await api.runImport("Writer fixture", async () => {
      accountId = await api.createAccount({ name: "Card" });
      investmentId = await api.createAccount({ name: "Investments", offbudget: true });
      adjustmentPayeeId = await api.createPayee({ name: "Balance Adjustment" });
    });
    const config: ActualConfig = {
      client: {
        serverURL: "https://example.test", sessionToken: "fixture", syncId: "fixture", encryptionPassword: undefined, dataDir: dir,
      },
      journalDir: join(dir, "journal"),
      writeEnabled: true,
      adjustmentPayeeId,
      sourceToActual: { [sourceId]: accountId, [balanceSourceId]: investmentId },
      suppressed: { [sourceId]: ["deleted-in-ynab"] },
      banks: {
        bmo: { accountMap: { [bankId]: sourceId } },
        questrade: { accountMap: { [balanceBankId]: balanceSourceId } },
      },
      model: undefined,
      paymentProcessors: [],
    };
    const local = localActualClient();
    let untilFailure = -1;
    const client = { ...local, async sync() {
      if (untilFailure-- === 0) throw new Error("sync failed");
    } };
    const writer = actualWriter(config, client);
    const pending: PendingTransaction = {
      messageId: "fixture@bank.test", bank: "bmo", accountId: sourceId,
      date: "2026-12-10", amountMilliunits: -12500, merchant: "Coffee House",
    };
    untilFailure = 1;
    await assert.rejects(writer.pending(pending), /sync failed/);
    const retry = actualWriter(config, client);
    await retry.pending(pending);
    const initial = await client.transactions(accountId);
    assert.equal(initial.length, 1);
    assert.equal(initial[0]?.cleared, false);

    const posted: SyncResult = { kind: "posted", accounts: [{ id: bankId, transactions: [
      { importId: "coffee", amountMilliunits: -12500, date: "2026-12-11", description: "Coffee House" },
      { importId: "same-amount", amountMilliunits: -12500, date: "2026-12-11", description: "Book Store" },
      { importId: "deleted-in-ynab", amountMilliunits: -10000, date: "2026-12-11", description: "Old merchant" },
    ] }] };
    await retry.import("bmo", posted);
    await retry.import("bmo", posted);
    await retry.pending(pending);
    const after = await client.transactions(accountId);
    assert.equal(after.length, 2);
    assert.equal(after.find(row => row.imported_id === "coffee")?.id, initial[0]?.id);
    assert.equal(after.find(row => row.imported_id === "coffee")?.cleared, true);
    const remove = after.find(row => row.imported_id === "same-amount");
    assert.ok(remove);
    await api.deleteTransaction(remove.id);
    await retry.import("bmo", posted);
    assert.equal((await client.transactions(accountId)).filter(row => !row.tombstone).length, 1);

    await retry.pending({ ...pending, messageId: "other@bank.test", merchant: "Another merchant" });
    await retry.pending({ ...pending, messageId: "third@bank.test", merchant: "Another merchant" });
    const ambiguous: SyncResult = { kind: "posted", accounts: [{ id: bankId, transactions: [
      { importId: "ambiguous", amountMilliunits: -12500, date: "2026-12-10", description: "Another merchant" },
    ] }] };
    const preview = actualWriter({ ...config, writeEnabled: false }, client);
    await assert.rejects(preview.import("bmo", ambiguous), /ambiguous transaction/);
    const saved = JSON.parse(await readFile(join(config.journalDir, "preview-bmo.json"), "utf8"));
    assert.equal(saved.held[0].incoming.importId, "ambiguous");
    assert.equal(saved.held[0].candidateIds.length, 2);
    assert.ok(!(await client.transactions(accountId)).some(row => row.imported_id === "ambiguous"));

    const balance: SyncResult = { kind: "balances", accounts: [{ id: balanceBankId, balanceMilliunits: 1485 }] };
    await preview.import("questrade", balance);
    assert.equal((await client.transactions(investmentId)).length, 0);
    await retry.import("questrade", balance);
    await retry.import("questrade", balance);
    const investments = await client.transactions(investmentId);
    assert.equal(investments.length, 1);
    assert.equal(investments[0]?.amount, 149);
    assert.equal(investments[0]?.reconciled, true);
    assert.equal(toCents(-1485), -149);
  } finally {
    await api.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

