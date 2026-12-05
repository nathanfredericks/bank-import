// Tests for scanning the S3 mailbox: tags, handoff, Message-ID duplicates, retries and held issues.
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
import { inbox } from "../../src/pending-transactions/inbox.ts";
import { readAlert } from "../../src/pending-transactions/read-alert.ts";
import type { PendingTransaction } from "../../src/shared/sync-result.ts";
import { answer, bmoBody, email, fakeModel, fixture, model, testConfig } from "./helpers.ts";

type Command =
  | ListObjectsV2Command
  | GetObjectCommand
  | GetObjectTaggingCommand
  | PutObjectTaggingCommand;

function setup(t: TestContext) {
  const config = testConfig();
  const objects = new Map<string, { raw: string; tags: Tag[]; received: Date }>();
  function add(key: string, raw: string, received = new Date("2026-11-09T02:31:00Z")) {
    objects.set("incoming/" + key, { raw, tags: [{ Key: "owner", Value: "ses" }], received });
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
    if (command instanceof GetObjectTaggingCommand) return { TagSet: structuredClone(object.tags) };
    if (command instanceof PutObjectTaggingCommand) {
      object.tags = structuredClone(command.input.Tagging!.TagSet!);
      return {};
    }
    return { Body: { transformToByteArray: async () => Buffer.from(object.raw) } };
  });

  const writes: PendingTransaction[] = [];
  const post = async (transaction: PendingTransaction) => {
    writes.push(transaction);
  };
  const scanner = (postWith = post) =>
    inbox(config, s3, (mail) => readAlert(mail, config, model), postWith);
  return { config, add, state, scan: scanner(), scanner, writes, objects };
}

test("BMO, Rogers and EQ alerts are posted once and tagged written", async (t) => {
  fakeModel(
    t,
    answer("18.54", "CORNER CAFE"),
    answer("1124.94", "EXAMPLE STORE, INC.", "2026-11-07", "1234"),
    answer("12.34", "", null, null),
  );
  const { add, state, scan, writes } = setup(t);
  add("0", fixture("bmo.eml"));
  add("1", fixture("rogers-bank.eml"));
  add("2", fixture("eq-bank.eml"));
  const { counts, issues } = await scan();
  assert.equal(counts.written, 3);
  assert.deepEqual(issues, []);
  assert.deepEqual(
    writes.map((row) => [row.bank, row.accountId, row.amountMilliunits, row.merchant]),
    [
      ["bmo", "bmo-card", -18540, "CORNER CAFE"],
      ["rogers-bank", "rogers-card", -1124940, "EXAMPLE STORE, INC."],
      ["eq-bank", "eq-card", -12340, undefined],
    ],
  );
  assert.deepEqual([state("0"), state("1"), state("2")], ["written", "written", "written"]);
  assert.equal((await scan()).counts.written, 0);
  assert.equal(writes.length, 3);
});

test("unknown, OTP and unverified mail is tagged ignored without asking the model", async (t) => {
  const requests = fakeModel(t, answer("18.54"));
  const { add, state, scan, writes } = setup(t);
  add("0", email({ sender: "stranger@bmo.com" }));
  add("1", email({ sender: "alert@eqbank.ca", subject: "EQ Bank One Time Passcode - 000000" }));
  add("2", email().replace(" dmarc=pass", " dmarc=fail"));
  const { counts, issues } = await scan();
  assert.equal(counts.ignored, 3);
  assert.deepEqual(issues, []);
  assert.deepEqual(writes, []);
  assert.equal(state("0"), "ignored");
  assert.equal(requests.length, 0);
});

test("alerts that can't be read are held and reported by bank", async (t) => {
  fakeModel(t, answer("99.99"));
  const { config, add, state, scan, writes } = setup(t);
  for (const route of config.email.slice(0, 2))
    config.email.push({ ...route, emailAddress: "alerts@bmo.com", emailSubject: "Purchase" });
  add("0", email()); // the model's amount isn't in the email
  add("1", email({ body: bmoBody.replace("4321", "9999") })); // no account
  add("2", email({ sender: "alert@eqbank.ca", subject: "Purchase made on your EQ Bank Card" }));
  add("3", email({ subject: "Purchase" }).replace("Message-ID: <one>\r\n", "")); // BMO or Rogers
  const { counts, issues } = await scan();
  assert.equal(counts.held, 4);
  assert.deepEqual(issues, [{ bank: "bmo" }, { bank: "bmo" }, { bank: "eq-bank" }, { bank: "unknown" }]);
  assert.equal(state("3"), "held");
  assert.deepEqual(writes, []);
});

test("mail from before the handoff is held without an issue or a model request", async (t) => {
  const requests = fakeModel(t, answer("18.54"));
  const { add, state, scan, writes } = setup(t);
  add("old-sent", email({ id: "a" }).replace("02:30:00", "01:00:00"));
  add("old-delivered", email({ id: "b" }), new Date("2026-11-09T02:00:00Z"));
  const { counts, issues } = await scan();
  assert.equal(counts.held, 2);
  assert.deepEqual(issues, []);
  assert.equal(state("old-sent"), "held");
  assert.equal(state("old-delivered"), "held");
  assert.deepEqual(writes, []);
  assert.equal(requests.length, 0);
});

test("a repeated Message-ID is tagged duplicate, a different one is posted", async (t) => {
  fakeModel(t, answer("18.54"));
  const { add, state, scan, writes } = setup(t);
  add("a", email());
  await scan();
  add("b", "X-Delivery: second\r\n" + email());
  add("c", email({ id: "another" }));
  const { counts } = await scan();
  assert.deepEqual([counts.written, counts.duplicate], [1, 1]);
  assert.equal(state("b"), "duplicate");
  assert.deepEqual(
    writes.map((row) => row.messageId),
    ["one", "another"],
  );
});

test("a failed post leaves the mail untagged so the next scan retries it", async (t) => {
  fakeModel(t, answer("18.54"));
  const { add, state, scanner, writes } = setup(t);
  add("a", email());
  const failing = scanner(async () => {
    throw new Error("writer down");
  });
  await assert.rejects(failing(), /writer down/);
  assert.equal(state("a"), undefined);
  await scanner()();
  assert.equal(state("a"), "written");
  assert.equal(writes.length, 1);
});

test("a model outage leaves the mail untagged so the next scan retries it", async (t) => {
  const requests = fakeModel(t, { status: 503, json: {} }, answer("18.54"));
  const { add, state, scan, writes } = setup(t);
  add("a", email());
  const first = await scan();
  assert.equal(first.counts.retried, 1);
  assert.deepEqual(first.issues, []);
  assert.equal(state("a"), undefined);
  assert.equal((await scan()).counts.written, 1);
  assert.equal(state("a"), "written");
  assert.equal(writes.length, 1);
  assert.equal(requests.length, 2);
});

test("held tags survive a restart and tagged mail is not read again", async (t) => {
  const requests = fakeModel(t, answer("99.99"));
  const { add, state, objects, scan, scanner } = setup(t);
  add("a", email());
  await scan();
  assert.equal(state("a"), "held");
  const restarted = scanner(async () => {
    throw new Error("must not post");
  });
  const { counts, issues } = await restarted();
  assert.deepEqual(issues, [{ bank: "bmo" }]);
  assert.equal(
    Object.values(counts).reduce((sum, n) => sum + n, 0),
    0,
  );
  assert.equal(requests.length, 1);
  objects.clear();
  assert.deepEqual((await restarted()).issues, []);
});
