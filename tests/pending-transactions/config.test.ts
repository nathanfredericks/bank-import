// Tests for reading PURCHASE_CONFIG and the other pending-transactions settings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../../src/pending-transactions/config.ts";

const row = {
  bank: "bmo",
  ynabAccountId: "bmo-card",
  emailAddress: "alerts@bmo.com",
  emailSubject: "BMO Credit Card Purchase Alert",
  last4: ["4321"],
};

function load(email: unknown[]) {
  process.env.PURCHASE_CONFIG = JSON.stringify({
    bucket: "test-inbox",
    email,
    banks: { "eq-bank": { alertAccountId: "eq-card" } },
  });
  process.env.MAIL_HANDOFF_AT = "2026-11-09T02:00:30Z";
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_MODEL = "test-model";
  return loadConfig().config;
}

test("each email route names its bank", () => {
  const rogers = { ...row, bank: "rogers-bank", last4: ["1234"] };
  assert.deepEqual(
    load([row, rogers]).email.map((route) => route.bank),
    ["bmo", "rogers-bank"],
  );
});

test("a route without a bank, or with another bank, fails at startup naming the row", () => {
  const { bank: _, ...withoutBank } = row;
  assert.throws(() => load([row, withoutBank]), /email\[1\]\.bank/);
  assert.throws(() => load([{ ...row, bank: "tangerine" }]), /email\[0\]\.bank/);
});

test("an unreadable PURCHASE_CONFIG is reported without quoting it", () => {
  process.env.PURCHASE_CONFIG = "{secret";
  assert.throws(() => loadConfig(), (error: Error) =>
    error.message === "PURCHASE_CONFIG is not valid JSON");
});
