// Shared setup for the pending-transaction tests: config, emails and a fake model.
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import type { Model } from "../../src/shared/ai.ts";
import type { Config } from "../../src/pending-transactions/config.ts";
import { installFakeFetch, type FakeResponse } from "../helpers/fake-fetch.ts";

export const model: Model = {
  key: "test-key",
  name: "test-model",
  baseUrl: "https://model.test/v1",
  reasoningEffort: "medium",
};

export function testConfig(): Config {
  return {
    bucket: "test-inbox",
    handoffAt: new Date("2026-11-09T02:00:30Z"),
    paymentProcessors: ["Square", "PayPal"],
    banks: { "eq-bank": { alertAccountId: "eq-card" } },
    email: [
      {
        bank: "bmo",
        ynabAccountId: "bmo-card",
        emailAddress: "ALERTS@bmo.com",
        emailSubject: "BMO Credit Card Purchase Alert",
        last4: ["4321"],
      },
      {
        bank: "rogers-bank",
        ynabAccountId: "rogers-card",
        emailAddress: "notifications@rogersbank.com",
        emailSubject: "Purchase Notification",
        last4: ["1234"],
      },
    ],
  };
}

// bmo.eml, rogers-bank.eml or eq-bank.eml
export function fixture(name: string) {
  return readFileSync(new URL("../fixtures/pending-transactions/" + name, import.meta.url), "utf8");
}

export const bmoBody =
  "Your purchase was approved. Amount: $18.54 Credit card: Ending in 4321 At: SQ *CORNER CAFE";

// A plain-text alert that passes the DMARC check, from BMO unless told otherwise.
export function email({
  body = bmoBody,
  sender = "alerts@bmo.com",
  subject = "BMO Credit Card Purchase Alert",
  id = "one",
} = {}) {
  return [
    "Authentication-Results: amazonses.com; spf=pass;",
    " dmarc=pass header.from=" + sender.split("@")[1],
    "From: Bank <" + sender + ">",
    "Subject: " + subject,
    "Date: Mon, 09 Nov 2026 02:30:00 +0000",
    "Message-ID: <" + id + ">",
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
  ].join("\r\n");
}

// The model's answer; the card digits default to those in bmoBody.
export function answer(
  amount: string,
  merchant = "CORNER CAFE",
  date: string | null = null,
  cardLast4: string | null = "4321",
) {
  return modelReply({ amount, merchant, date, cardLast4 });
}

// A Responses API reply whose text is `value` as JSON (or as written when it is a string).
export function modelReply(value: unknown): FakeResponse {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    json: { output: [{ type: "message", content: [{ type: "output_text", text }] }] },
  };
}

// Replaces fetch for this test. The model gives these replies in order, repeating the last;
// with none, every request fails like a network error.
export function fakeModel(t: TestContext, ...replies: FakeResponse[]) {
  const fake = installFakeFetch({
    routes: [{ method: "POST", url: model.baseUrl + "/responses", responses: replies }],
  });
  t.after(() => fake.restore());
  return fake.requests;
}
