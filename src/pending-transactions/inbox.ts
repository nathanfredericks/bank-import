// Scans the S3 mailbox, hands each new email over once, and records the outcome in S3 object tags.
import {
  GetObjectCommand,
  GetObjectTaggingCommand,
  paginateListObjectsV2,
  PutObjectTaggingCommand,
  type S3Client,
  type Tag,
} from "@aws-sdk/client-s3";
import type { ParsedMail } from "mailparser";
import type { PendingTransaction } from "../shared/sync-result.ts";
import { parseEmail, type Alert, type IssueBank } from "./read-alert.ts";

// An email the owner should look at, shown on the update mode page.
export type Issue = { bank: IssueBank };
type Outcome = "written" | "duplicate" | "held" | "ignored";
export type Scan = {
  counts: Record<Outcome | "oversized" | "retried", number>;
  issues: Issue[];
};

const prefix = "incoming/";
const maxBytes = 5 * 1024 * 1024;
const stateTag = "bank-bridge-purchase";
const bankTag = "bank-bridge-purchase-bank";

// Each scan lists the mailbox, reads untagged emails and tags them. The tags are the only
// lasting record, so a restart loses nothing but the caches below.
export function inbox(
  config: { bucket: string; handoffAt: Date },
  s3: S3Client,
  readAlert: (email: ParsedMail) => Promise<Alert>,
  post: (transaction: PendingTransaction) => Promise<void>,
) {
  const Bucket = config.bucket;
  // Every tagged email seen, keyed by S3 key, with its issue if it was held.
  const seen = new Map<string, Issue | undefined>();
  const written = new Set<string>();

  async function handle(Key: string, received: Date, size: number, counts: Scan["counts"]) {
    const tags = (await s3.send(new GetObjectTaggingCommand({ Bucket, Key }))).TagSet ?? [];
    const state = tags.find((tag) => tag.Key === stateTag)?.Value;
    if (state) {
      seen.set(Key, state === "held" ? issueFrom(tags) : undefined);
      return;
    }
    if (size > maxBytes) {
      counts.oversized++;
      return;
    }

    async function tag(outcome: Outcome, bank?: IssueBank) {
      const added = [
        { Key: stateTag, Value: outcome },
        ...(bank ? [{ Key: bankTag, Value: bank }] : []),
      ];
      await s3.send(
        new PutObjectTaggingCommand({ Bucket, Key, Tagging: { TagSet: [...tags, ...added] } }),
      );
      seen.set(Key, bank ? { bank } : undefined);
      counts[outcome]++;
    }

    // The previous importer handled mail delivered before the handoff.
    if (received < config.handoffAt) return tag("held");

    const object = await s3.send(new GetObjectCommand({ Bucket, Key }));
    const email = await parseEmail(Buffer.from(await object.Body!.transformToByteArray()));
    const alert = await readAlert(email);
    if (alert.kind === "ignored") return tag("ignored");
    if (alert.kind === "retry") {
      console.error("Purchase alert " + Key + " will be retried: " + alert.reason);
      counts.retried++;
      return;
    }
    if (alert.kind === "held") {
      console.error("Purchase alert " + Key + " is held: " + alert.reason);
      return tag("held", alert.bank);
    }
    const { transaction } = alert;
    if (written.has(transaction.messageId)) return tag("duplicate");
    await post(transaction);
    written.add(transaction.messageId);
    await tag("written");
  }

  return async function scan(): Promise<Scan> {
    const counts = { written: 0, duplicate: 0, held: 0, ignored: 0, oversized: 0, retried: 0 };
    const listed = new Set<string>();
    for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket, Prefix: prefix })) {
      for (const { Key, LastModified, Size } of page.Contents ?? []) {
        if (!Key || !LastModified || Size === undefined) throw new Error("Incomplete S3 listing");
        if (Key === prefix) continue;
        listed.add(Key);
        if (!seen.has(Key)) await handle(Key, LastModified, Size, counts);
      }
    }
    for (const key of seen.keys()) if (!listed.has(key)) seen.delete(key);
    return { counts, issues: [...seen.values()].filter((issue) => issue !== undefined) };
  };
}

function issueFrom(tags: Tag[]): Issue | undefined {
  const bank = tags.find((tag) => tag.Key === bankTag)?.Value;
  if (bank === "bmo" || bank === "rogers-bank" || bank === "eq-bank" || bank === "unknown")
    return { bank };
}
