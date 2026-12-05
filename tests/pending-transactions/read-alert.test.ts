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
    answer("1124.94", "EXAMPLE STORE, INC.", "2026-11-07", "1234"),
    answer("12.34", "", null, null),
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
  assert.deepEqual(sent.text.format.schema.required, ["amount", "merchant", "date", "cardLast4"]);
  assert.ok(sent.text.format.schema.properties.cardLast4.description);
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
    modelReply({ amount: "18.54", date: null, cardLast4: "4321" }),
    modelReply({ amount: 18.54, merchant: "CAFE", date: null, cardLast4: "4321" }),
    { json: { output: [] } },
  );
  for (let i = 0; i < 5; i++) {
    const alert = await read(email());
    assert.equal(alert.kind, "held");
    assert.equal("bank" in alert && alert.bank, "bmo");
  }
});

test("the card's last 4 digits from the model pick the account, and anything unclear is held", async (t) => {
  const config = testConfig();
  config.email.push({ ...config.email[0]!, ynabAccountId: "bmo-other", last4: ["9876"] });
  // A route without last 4 digits never matches a card alert.
  config.email.push({ ...config.email[0]!, ynabAccountId: "bmo-any", last4: [] });
  const cases: [string, string | null, string][] = [
    [bmoBody, "4321", "bmo-card"],
    [bmoBody.replace("4321", "9876"), "9876", "bmo-other"],
    // The digits must be written in the email, as a number of their own.
    [bmoBody, "9876", "held"],
    [bmoBody.replace("4321", "54321"), "4321", "held"],
    [bmoBody.replace("$18.54", "$4321.00").replace("4321 At", "9999 At"), "4321", "held"],
    [bmoBody.replace("$18.54", "$4,321.00").replace("4321 At", "9999 At"), "4321", "held"],
    // No route lists these digits, or the model found none.
    [bmoBody.replace("4321", "5555"), "5555", "held"],
    [bmoBody, null, "held"],
  ];
  fakeModel(t, ...cases.map(([, last4]) => answer("18.54", "CAFE", null, last4)));
  for (const [body, , expected] of cases) {
    const alert = await read(email({ body }), config);
    assert.equal(alert.kind === "pending" ? alert.transaction.accountId : alert.kind, expected);
  }
});

test("card alerts whose routes list no last 4 digits are held before the model", async (t) => {
  const requests = fakeModel(t, answer("18.54"));
  const config = testConfig();
  config.email[0]!.last4 = [];
  assert.deepEqual(await read(email(), config), {
    kind: "held",
    reason: "no route lists the card's last 4 digits",
    bank: "bmo",
  });
  assert.equal(requests.length, 0);
});

test("routes from different banks for one card make the issue's bank unknown", async (t) => {
  fakeModel(t, answer("18.54"));
  const config = testConfig();
  config.email[1] = { ...config.email[1]!, emailAddress: "alerts@bmo.com", emailSubject: "BMO Credit Card Purchase Alert", last4: ["4321"] };
  const alert = await read(email(), config);
  assert.equal(alert.kind, "held");
  assert.equal("bank" in alert && alert.bank, "unknown");
});

const rogersAlert = email({
  sender: "notifications@rogersbank.com",
  subject: "Purchase Notification",
  body: "A purchase of $18.54 on Nov 07, 2026 on your credit card ending in 1234.",
});

test("a Rogers alert's own date is used only within the 31 days before the email was sent", async (t) => {
  const dates = ["2026-10-08", "2026-11-08", "2026-10-07", "2026-11-09", "2026-02-30", "Nov 7", null];
  fakeModel(t, ...dates.map((date) => answer("18.54", "CAFE", date, "1234")));
  const used = [];
  for (const _ of dates) {
    const alert = await read(rogersAlert);
    used.push(alert.kind === "pending" ? alert.transaction.date : alert.kind);
  }
  // The email was sent at 22:30 on Nov 8 in Halifax.
  assert.deepEqual(used, ["2026-10-08", "2026-11-08", "2026-11-08", "2026-11-08", "2026-11-08", "2026-11-08", "2026-11-08"]);
});

test("BMO and EQ alerts are dated by when the email was sent", async (t) => {
  fakeModel(t, answer("18.54", "CAFE", "2026-11-01"), answer("18.54", "", "2026-11-01", null));
  const bmo = await read(email());
  assert.equal(bmo.kind === "pending" && bmo.transaction.date, "2026-11-08");
  const eq = await read(email({ sender: "alert@eqbank.ca", subject: "Purchase made on your EQ Bank Card" }));
  assert.equal(eq.kind === "pending" && eq.transaction.date, "2026-11-08");
});
