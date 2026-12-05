// Tests for reading one purchase alert email with the model and checking its answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEmail, readAlert } from "../../src/pending-transactions/read-alert.ts";
import { answer, bmoBody, email, fakeModel, fixture, model, modelReply, testConfig } from "./helpers.ts";

async function read(raw: string, config = testConfig()) {
  return readAlert(await parseEmail(Buffer.from(raw)), config, model);
}

test("BMO, Rogers and EQ alerts are decoded by the model", async (t) => {
  const requests = fakeModel(
    t,
    answer("18.54", "CORNER CAFE"),
    answer("1124.94", "EXAMPLE STORE, INC.", "2026-11-07"),
    answer("12.34", ""),
  );
  assert.deepEqual(await read(fixture("bmo.eml")), {
    kind: "pending",
    transaction: {
      messageId: "bmo-0001@mail.bmo.com",
      bank: "bmo",
      accountId: "bmo-card",
      date: "2026-11-08",
      amountMilliunits: -18540,
      merchant: "CORNER CAFE",
    },
  });
  assert.deepEqual(await read(fixture("rogers-bank.eml")), {
    kind: "pending",
    transaction: {
      messageId: "rogers-0001@rogersbank.com",
      bank: "rogers-bank",
      accountId: "rogers-card",
      date: "2026-11-07",
      amountMilliunits: -1124940,
      merchant: "EXAMPLE STORE, INC.",
    },
  });
  // EQ alerts name no merchant.
  assert.deepEqual(await read(fixture("eq-bank.eml")), {
    kind: "pending",
    transaction: {
      messageId: "eq-0001@eqbank.ca",
      bank: "eq-bank",
      accountId: "eq-card",
      date: "2026-11-08",
      amountMilliunits: -12340,
    },
  });

  assert.equal(requests.length, 3);
  const sent = JSON.parse(requests[0]!.body!);
  assert.equal(sent.model, "test-model");
  assert.equal(
    sent.instructions,
    "Extract the amount and merchant from the credit card alert. " +
      "Square, PayPal are payment processors, not merchants. Do not include them in the merchant.",
  );
  assert.match(sent.input, /^YOUR PURCHASE WAS APPROVED Amount:\$18\.54 Credit card:Ending in 4321 At:SQ \*CORNER CAFE/);
  assert.equal(sent.store, false);
  assert.deepEqual(sent.text.format.schema.required, ["amount", "merchant", "date"]);
});

test("without payment processors the prompt is the first sentence only", async (t) => {
  const requests = fakeModel(t, answer("18.54"));
  const config = testConfig();
  config.paymentProcessors = [];
  assert.equal((await read(email(), config)).kind, "pending");
  assert.equal(
    JSON.parse(requests[0]!.body!).instructions,
    "Extract the amount and merchant from the credit card alert.",
  );
});

test("unverified, unrouted and pre-handoff mail never reaches the model", async (t) => {
  const requests = fakeModel(t, answer("18.54"));
  const original = email();
  const ignored = [
    email({ sender: "stranger@bmo.com" }),
    email({ subject: "BMO Credit Card Payment Received" }),
    email({ sender: "alert@eqbank.ca", subject: "EQ Bank One Time Passcode - 000000" }),
    original
      .replace(" dmarc=pass", " dmarc=fail")
      .replace("From:", "Authentication-Results: amazonses.com; dmarc=pass header.from=bmo.com\r\nFrom:"),
    original.replace("header.from=bmo.com", "header.from=bmo.com.attacker"),
    original.replace("amazonses.com;", "different.example;"),
    original.replace(" dmarc=pass", " spf=pass"),
    original.replace("From:", "From: second@example.com\r\nFrom:"),
    original.replace("<alerts@bmo.com>", "<alerts@bmo.com>, other@example.com"),
    original.replace("Subject: BMO Credit Card Purchase Alert\r\n", ""),
  ];
  for (const raw of ignored) assert.deepEqual(await read(raw), { kind: "ignored" });

  // Held without a bank, so the owner isn't shown an issue.
  assert.deepEqual(await read(original.replace("02:30:00", "01:00:00")), {
    kind: "held",
    reason: "sent before MAIL_HANDOFF_AT",
  });
  assert.equal(requests.length, 0);
});

test("alerts without a usable Message-ID or Date are held for their bank", async (t) => {
  const requests = fakeModel(t, answer("18.54"));
  const mail = [
    email().replace("Message-ID: <one>\r\n", ""),
    email().replace("<one>", "<one>\r\nMessage-ID: <two>"),
    email().replace("<one>", "<one two>"),
    email().replace("Mon, 09 Nov 2026 02:30:00 +0000", "invalid"),
  ];
  for (const raw of mail) assert.deepEqual((await read(raw)).kind, "held");
  assert.deepEqual(await read(mail[0]!), { kind: "held", reason: "no single Message-ID", bank: "bmo" });
  assert.equal(requests.length, 0);
});

test("an amount that is not written in the email is held", async (t) => {
  // The model's answers: an amount the email doesn't have, part of a longer number, and one from nowhere.
  fakeModel(t, answer("18.45"), answer("8.54"), answer("18.54"), answer("0.00"));
  for (const raw of [
    email(),
    email(),
    email({ body: "Your purchase was approved on the card ending in 4321." }),
    email({ body: bmoBody.replace("$18.54", "$0.00") }),
  ]) {
    const alert = await read(raw);
    assert.equal(alert.kind, "held");
    assert.equal("bank" in alert && alert.bank, "bmo");
  }
});

test("amounts with thousands separators are matched without the commas", async (t) => {
  fakeModel(t, answer("1234.56"), answer("1234567.89"), answer("1,234.56"));
  for (const [written, milliunits] of [
    ["$1,234.56", -1234560],
    ["$1,234,567.89", -1234567890],
  ] as const) {
    const alert = await read(email({ body: bmoBody.replace("$18.54", written) }));
    assert.equal(alert.kind === "pending" && alert.transaction.amountMilliunits, milliunits);
  }
  // The answer itself must not use separators.
  assert.equal((await read(email({ body: bmoBody.replace("$18.54", "$1,234.56") }))).kind, "held");
});

for (const [name, reply] of [
  ["HTTP 500", { status: 500, json: { error: "down" } }],
  ["HTTP 429", { status: 429, json: { error: "slow down" } }],
  ["a network error", undefined],
] as const) {
  test(`${name} from the model is retried later`, async (t) => {
    const requests = reply ? fakeModel(t, reply) : fakeModel(t);
    const alert = await read(email());
    assert.equal(alert.kind, "retry");
    assert.equal(requests.length, 1);
  });
}

test("answers the model can't give again are held", async (t) => {
  fakeModel(
    t,
    { status: 400, json: { error: "bad request" } },
    modelReply("not json"),
    modelReply({ amount: "18.54", date: null }),
    modelReply({ amount: 18.54, merchant: "CAFE", date: null }),
    { json: { output: [] } },
  );
  for (let i = 0; i < 5; i++) {
    const alert = await read(email());
    assert.equal(alert.kind, "held");
    assert.equal("bank" in alert && alert.bank, "bmo");
  }
});

test("the card's last 4 digits pick the account, and anything unclear is held", async (t) => {
  const requests = fakeModel(t, answer("18.54"));
  const config = testConfig();
  config.email.push({ ...config.email[0]!, ynabAccountId: "bmo-other", last4: ["9876"] });
  const pick = async (body: string) => {
    const alert = await read(email({ body }), config);
    return alert.kind === "pending" ? alert.transaction.accountId : alert.kind;
  };
  assert.equal(await pick(bmoBody), "bmo-card");
  assert.equal(await pick(bmoBody.replace("4321", "9876")), "bmo-other");
  assert.equal(await pick(bmoBody + " Also ending in 9876."), "held");
  assert.equal(await pick(bmoBody.replace("4321", "5555")), "held");
  assert.equal(await pick(bmoBody.replace("4321", "54321")), "held");
  assert.equal(requests.length, 2);

  // A route without last 4 digits always matches, so it can't share an address with another.
  config.email.push({ ...config.email[0]!, ynabAccountId: "bmo-any", last4: [] });
  assert.equal(await pick(bmoBody), "held");

  // Routes from different banks make the issue's bank unknown.
  config.email = [config.email[0]!, { ...config.email[1]!, emailAddress: "alerts@bmo.com", emailSubject: "BMO Credit Card Purchase Alert", last4: ["4321"] }];
  const alert = await read(email(), config);
  assert.equal("bank" in alert && alert.bank, "unknown");
});

test("the model's date is used only within the 31 days before the email was sent", async (t) => {
  const dates = ["2026-10-08", "2026-11-08", "2026-10-07", "2026-11-09", "2026-02-30", "Nov 7"];
  fakeModel(t, ...dates.map((date) => answer("18.54", "CAFE", date)));
  const used = [];
  for (const _ of dates) {
    const alert = await read(email());
    used.push(alert.kind === "pending" ? alert.transaction.date : alert.kind);
  }
  // The email was sent at 22:30 on Nov 8 in Halifax.
  assert.deepEqual(used, ["2026-10-08", "2026-11-08", "2026-11-08", "2026-11-08", "2026-11-08", "2026-11-08"]);
});
