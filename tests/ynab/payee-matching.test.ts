// Tests for payee matching: merchant cleanup, candidate payees, the prompt, chunking and fallbacks.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Model } from "../../src/shared/ai.ts";
import { cleanMerchant, matchPayees, payeeCandidates } from "../../src/ynab/payee-matching.ts";

const model: Model = { key: "fixture", name: "fixture-model", baseUrl: "https://model.invalid/v1", reasoningEffort: "medium" };

type Prompt = { instructions: string; input: string; store?: boolean };

// Each model call gets `answer(merchants)`; return a Response, or throw to simulate a network error.
function fakeModel(t: TestContext, answer: (merchants: string[]) => Response | Promise<Response>) {
  const prompts: Prompt[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    assert.equal(String(input), "https://model.invalid/v1/responses");
    const prompt = JSON.parse(String(init.body)) as Prompt;
    prompts.push(prompt);
    return answer(JSON.parse(prompt.input));
  });
  t.mock.method(console, "warn", () => {});
  return prompts;
}

function reply(text: string) {
  return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text }] }] });
}
const payees = (names: string[]) => reply(JSON.stringify({ payees: names }));

test("cleanMerchant strips payment processor prefixes", () => {
  assert.equal(cleanMerchant("TST* PIZZA PLACE"), "PIZZA PLACE");
  assert.equal(cleanMerchant("SQ *COFFEE SHOP"), "COFFEE SHOP");
  assert.equal(cleanMerchant("SQ * COFFEE SHOP"), "COFFEE SHOP");
  assert.equal(cleanMerchant("PAYPAL *EBAY"), "EBAY");
  // A reference number after the star is part of the merchant.
  assert.equal(cleanMerchant("AMZN Mktp CA*AB12CD"), "AMZN Mktp CA*AB12CD");
  assert.equal(cleanMerchant("TIM HORTONS #1234"), "TIM HORTONS #1234");
  assert.equal(cleanMerchant("SQUARE: Bakery", ["Square"]), "Bakery");
  assert.equal(cleanMerchant("Squareone Mall", ["Square"]), "Squareone Mall");
  assert.equal(cleanMerchant("Toast", ["Toast"]), "Toast");
});

test("candidates exclude deleted, transfer, adjustment and YNAB's own payees", () => {
  const payee = (id: string, name: string, extra = {}) => ({ id, name, deleted: false, transfer_account_id: null, ...extra });
  assert.deepEqual(
    payeeCandidates(
      [
        payee("tims", "Tim Hortons"),
        payee("old", "Old Shop", { deleted: true }),
        payee("transfer", "Transfer : Chequing", { transfer_account_id: "chequing" }),
        payee("adjust", "Market Value Change"),
        payee("start", "Starting Balance"),
        payee("reconcile", "Reconciliation Balance Adjustment"),
      ],
      "adjust",
    ),
    ["Tim Hortons"],
  );
});

test("the prompt lists the payees first, then the Go instruction; merchants are the input", async (t) => {
  const prompts = fakeModel(t, () => payees(["Tim Hortons", "Pizza Place"]));
  const names = await matchPayees(model, ["TIM HORTONS #12", "TST* PIZZA PLACE"], ["Tim Hortons", "Shell"]);
  assert.deepEqual([...names], [
    ["TIM HORTONS #12", "Tim Hortons"],
    ["TST* PIZZA PLACE", "Pizza Place"],
  ]);
  assert.equal(prompts.length, 1);
  const { instructions, input, store } = prompts[0]!;
  assert.ok(instructions.startsWith("Payees:\n* Tim Hortons\n* Shell\n\n"), instructions);
  assert.match(instructions, /select the payee from the list for the same business/);
  assert.match(instructions, /common name in Title Case, without store numbers, locations, web domains/);
  assert.deepEqual(JSON.parse(input), ["TIM HORTONS #12", "PIZZA PLACE"]);
  assert.equal(store, false);
});

test("a new Title Case payee name passes through, trimmed", async (t) => {
  fakeModel(t, () => payees(["  Corner Bakery  "]));
  assert.equal((await matchPayees(model, ["CORNER BAKERY 0042"], [])).get("CORNER BAKERY 0042"), "Corner Bakery");
});

test("identical merchants are asked once, and 45 merchants take three calls", async (t) => {
  const prompts = fakeModel(t, (merchants) => payees(merchants.map((m) => "Payee " + m)));
  const merchants = Array.from({ length: 45 }, (_, i) => "M" + i);
  const names = await matchPayees(model, [...merchants, "M0", "M1"], []);
  assert.deepEqual(prompts.map((prompt) => JSON.parse(prompt.input).length), [20, 20, 5]);
  assert.equal(names.size, 45);
  assert.equal(names.get("M44"), "Payee M44");
});

test("an answer of the wrong length falls back for that chunk only", async (t) => {
  let call = 0;
  fakeModel(t, (merchants) => payees(++call === 1 ? ["Only One"] : merchants.map((m) => "Payee " + m)));
  const merchants = Array.from({ length: 25 }, (_, i) => "M" + i);
  const names = await matchPayees(model, merchants, []);
  assert.equal(names.get("M0"), "M0");
  assert.equal(names.get("M19"), "M19");
  assert.equal(names.get("M20"), "Payee M20");
});

test("an empty or over-long payee name keeps the merchant", async (t) => {
  fakeModel(t, () => payees(["   ", "x".repeat(201), "Fine"]));
  assert.deepEqual([...(await matchPayees(model, ["A", "B", "C"], [])).values()], ["A", "B", "Fine"]);
});

test("every model failure keeps the raw description", async (t) => {
  const failures: [string, () => Response | Promise<Response>][] = [
    ["network error", () => Promise.reject(new TypeError("fetch failed"))],
    ["HTTP 500", () => new Response("oops", { status: 500 })],
    ["HTTP 429", () => new Response(null, { status: 429 })],
    ["bad JSON", () => reply("not json")],
    ["wrong shape", () => reply('{"payee":"Tim Hortons"}')],
    ["no output", () => Response.json({ output: [] })],
    ["timeout", () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"))],
  ];
  for (const [name, failure] of failures) {
    await t.test(name, async (t) => {
      fakeModel(t, failure);
      const names = await matchPayees(model, ["SQ *COFFEE"], ["Coffee"]);
      assert.deepEqual([...names], [["SQ *COFFEE", "SQ *COFFEE"]]);
    });
  }
});

test("a model URL that is not HTTPS is never called", async (t) => {
  const prompts = fakeModel(t, () => payees(["X"]));
  const names = await matchPayees({ ...model, baseUrl: "http://model.invalid/v1" }, ["SHOP"], []);
  assert.equal(names.get("SHOP"), "SHOP");
  assert.equal(prompts.length, 0);
});
