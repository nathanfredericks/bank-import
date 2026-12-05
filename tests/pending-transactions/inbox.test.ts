// Tests for turning purchase alert emails into pending transactions.
import {
  GetObjectCommand,
  GetObjectTaggingCommand,
  ListObjectsV2Command,
  PutObjectTaggingCommand,
  S3Client,
  type Tag,
} from "@aws-sdk/client-s3";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  purchaseScanner,
  type PendingPurchase,
  type PurchaseConfig,
} from "../../src/pending-transactions/inbox.ts";

const bmoBody =
  "Amount: $18.54 Credit card: Ending in 4321 At: IC* SHOP Sign in to review your updated balance";
const rogersBody =
  "A recurring payment of $1,124.94 on Nov 07, 2026 on your credit card ending in 1234. " +
  "Details: SHOP, INC. https://example.invalid/";
const eqBody = "A $12.34 purchase has been made on your EQ Bank Card.";
const eqSubject = "Purchase made on your EQ Bank Card";

function email(
  body = bmoBody,
  sender = "card@bmo.example",
  subject = "Purchase",
  id = "one",
) {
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

type Command =
  | ListObjectsV2Command
  | GetObjectCommand
  | GetObjectTaggingCommand
  | PutObjectTaggingCommand;

function setup(t: TestContext) {
  const config: PurchaseConfig = {
    bucket: "test-inbox",
    receivedSince: new Date("2026-11-09T02:00:30Z"),
    banks: { "eq-bank": { alertAccountId: "eq-card" } },
    email: [
      {
        ynabAccountId: "bmo-card",
        emailAddress: "CARD@bmo.example",
        emailSubject: "Purchase",
        last4: ["4321"],
      },
      {
        bank: "rogers-bank",
        ynabAccountId: "rogers-card",
        emailAddress: "card@rogers.example",
        emailSubject: "Payment",
        last4: ["1234"],
      },
    ],
  };
  const objects = new Map<
    string,
    { raw: string; tags: Tag[]; received: Date }
  >();
  function add(
    key: string,
    raw: string,
    received = new Date("2026-11-09T02:31:00Z"),
  ) {
    objects.set("incoming/" + key, {
      raw,
      tags: [{ Key: "owner", Value: "ses" }],
      received,
    });
  }
  function state(key: string) {
    const tags = objects.get("incoming/" + key)?.tags;
    return tags?.find((tag) => tag.Key === "bank-bridge-purchase")?.Value;
  }
  const s3 = new S3Client({ region: "us-east-1" });
  t.after(() => s3.destroy());
  t.mock.method(s3, "send", async (command: Command) => {
    assert.equal(command.input.Bucket, config.bucket);
    if (command instanceof ListObjectsV2Command) {
      assert.equal(command.input.Prefix, "incoming/");
      return {
        Contents: [
          { Key: "incoming/", Size: 0, LastModified: new Date() },
          ...[...objects].sort().map(([Key, object]) => ({
            Key,
            LastModified: object.received,
            Size: Buffer.byteLength(object.raw),
          })),
        ],
      };
    }
    const object = objects.get(command.input.Key!)!;
    if (command instanceof GetObjectTaggingCommand)
      return { TagSet: structuredClone(object.tags) };
    if (command instanceof PutObjectTaggingCommand) {
      object.tags = structuredClone(command.input.Tagging!.TagSet!);
      return {};
    }
    return {
      Body: { transformToByteArray: async () => Buffer.from(object.raw) },
    };
  });
  const writes: PendingPurchase[] = [];
  const post = async (purchase: PendingPurchase) => {
    writes.push(purchase);
  };
  const scan = purchaseScanner(config, s3, post);
  return { config, add, state, scan, writes, objects, s3, post };
}

test("BMO, Rogers and EQ alerts are posted with account, date, amount, descriptor", async (t) => {
  const { add, state, scan, writes } = setup(t);
  const html =
    "<p>" +
    rogersBody.replace("SHOP, INC.", "<strong>SHOP, INC.</strong>") +
    "</p>";
  const rogers = email(
    Buffer.from(html).toString("base64"),
    "card@rogers.example",
    "Payment",
    "two",
  )
    .replace("text/plain", "text/html")
    .replace(
      "charset=utf-8",
      "charset=utf-8\r\nContent-Transfer-Encoding: base64",
    );
  add("0", email());
  add("1", rogers);
  add("2", email(eqBody, "alert@eqbank.ca", eqSubject, "three"));
  const { counts, issues } = await scan();
  assert.equal(counts.written, 3);
  assert.deepEqual(issues, []);
  assert.deepEqual(writes, [
    {
      messageId: "one",
      bank: "bmo",
      accountId: "bmo-card",
      date: "2026-11-08",
      amountMilliunits: -18540,
      descriptor: "IC* SHOP",
    },
    {
      messageId: "two",
      bank: "rogers-bank",
      accountId: "rogers-card",
      date: "2026-11-07",
      amountMilliunits: -1124940,
      descriptor: "SHOP, INC",
    },
    {
      messageId: "three",
      bank: "eq-bank",
      accountId: "eq-card",
      date: "2026-11-08",
      amountMilliunits: -12340,
    },
  ]);
  assert.equal(state("0"), "written");
  assert.equal((await scan()).counts.written, 0);
  assert.equal(writes.length, 3);
});

test("unknown, OTP and unverified senders are tagged ignored without posting", async (t) => {
  const { add, state, scan, writes } = setup(t);
  const original = email();
  const mail = [
    email(bmoBody, "stranger@bmo.example"),
    email(bmoBody, "card@bmo.example", "Purchase summary"),
    email(eqBody, "alert@eqbank.ca", "EQ Bank One Time Passcode - 000000"),
    original
      .replace(" dmarc=pass", " dmarc=fail")
      .replace(
        "From:",
        "Authentication-Results: amazonses.com; dmarc=pass header.from=bmo.example\r\nFrom:",
      ),
    original.replace(
      "header.from=bmo.example",
      "header.from=bmo.example.attacker",
    ),
    original.replace("amazonses.com;", "different.example;"),
    original.replace(" dmarc=pass", " spf=pass"),
    original.replace("From:", "From: second@example.com\r\nFrom:"),
    original.replace(
      "<card@bmo.example>",
      "<card@bmo.example>, other@example.com",
    ),
  ];
  mail.forEach((raw, i) => add(String(i), raw));
  const { counts, issues } = await scan();
  assert.equal(counts.ignored, mail.length);
  assert.deepEqual(issues, []);
  assert.deepEqual(writes, []);
  assert.equal(state("0"), "ignored");
});

test("recognized alerts that cannot be resolved are held and reported by bank", async (t) => {
  const { config, add, state, scan, writes } = setup(t);
  const mail = [
    email(bmoBody.replace("4321", "9999")),
    email(rogersBody.replace("1234", "4321"), "card@rogers.example", "Payment"),
    email(bmoBody + " " + bmoBody),
    email(bmoBody.replace("$18.54", "$0.00")),
    email(bmoBody.replace("$18.54", "$1,2.54")),
    email(bmoBody.replace("$18.54", "$999999999999999.99")),
    email(
      rogersBody.replace("Nov 07", "Nov 31"),
      "card@rogers.example",
      "Payment",
    ),
    email().replace("Message-ID: <one>\r\n", ""),
    email().replace("<one>", "<one>\r\nMessage-ID: <two>"),
    email().replace("Mon, 09 Nov 2026 02:30:00 +0000", "invalid"),
    email(eqBody + eqBody, "alert@eqbank.ca", eqSubject),
    email(eqBody, "alert@eqbank.ca", eqSubject),
    email("Unrecognized alert format"),
  ];
  config.email = [
    ...config.email,
    { ...config.email[0]!, ynabAccountId: "other" },
  ];
  config.banks["eq-bank"].alertAccountId = " ";
  mail.forEach((raw, i) => add(String(i), raw));
  const { counts, issues } = await scan();
  assert.equal(counts.held, mail.length);
  assert.equal(issues.length, mail.length);
  assert.equal(issues.filter((issue) => issue.bank === "eq-bank").length, 2);
  assert.equal(state("12"), "held");
  assert.deepEqual(writes, []);
});

test("mail from before the handoff is held without an issue", async (t) => {
  const { add, state, scan, writes } = setup(t);
  add(
    "old-sent",
    email().replace("02:30:00", "01:00:00").replace("<one>", "<a>"),
  );
  add(
    "old-delivered",
    email().replace("<one>", "<b>"),
    new Date("2026-11-09T02:00:00Z"),
  );
  const { counts, issues } = await scan();
  assert.equal(counts.held, 2);
  assert.deepEqual(issues, []);
  assert.equal(state("old-sent"), "held");
  assert.deepEqual(writes, []);
});

test("a repeated Message-ID is tagged duplicate, a different one is posted", async (t) => {
  const { add, state, scan, writes } = setup(t);
  add("a", email());
  await scan();
  add("b", "X-Delivery: second\r\n" + email());
  add("c", email().replace("<one>", "<another>"));
  const { counts } = await scan();
  assert.deepEqual([counts.written, counts.duplicate], [1, 1]);
  assert.equal(state("b"), "duplicate");
  assert.deepEqual(
    writes.map((row) => row.messageId),
    ["one", "another"],
  );
});

test("a failed post leaves the mail untagged so the next scan retries it", async (t) => {
  const { config, add, state, s3, post, writes } = setup(t);
  add("a", email());
  const failing = purchaseScanner(config, s3, async () => {
    throw new Error("writer down");
  });
  await assert.rejects(failing(), /writer down/);
  assert.equal(state("a"), undefined);
  await purchaseScanner(config, s3, post)();
  assert.equal(state("a"), "written");
  assert.equal(writes.length, 1);
});

test("held tags survive a restart and tagged mail is not read again", async (t) => {
  const { config, add, state, objects, s3, scan } = setup(t);
  add("a", email("Unrecognized alert format"));
  await scan();
  assert.equal(state("a"), "held");
  const restarted = purchaseScanner(config, s3, async () => {
    throw new Error("must not post");
  });
  const { counts, issues } = await restarted();
  assert.deepEqual(issues, [{ bank: "unknown" }]);
  assert.equal(
    Object.values(counts).reduce((sum, n) => sum + n, 0),
    0,
  );
  objects.clear();
  assert.deepEqual((await restarted()).issues, []);
});
