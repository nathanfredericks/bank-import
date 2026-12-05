// Reads purchase alert emails from S3 and turns them into pending transactions.
import {
  GetObjectCommand,
  GetObjectTaggingCommand,
  paginateListObjectsV2,
  PutObjectTaggingCommand,
  type S3Client,
  type Tag,
} from "@aws-sdk/client-s3";
import { simpleParser, type ParsedMail } from "mailparser";
import { z } from "zod";
import { halifaxDate } from "../shared/dates.ts";

export const purchaseSource = z.object({
  bucket: z.string().min(1),
  email: z.array(
    z.object({
      bank: z.string().optional(),
      ynabAccountId: z.string().min(1),
      emailAddress: z.email(),
      emailSubject: z.string().min(1),
      last4: z.array(z.string().regex(/^\d{4}$/)),
    }),
  ),
  banks: z.object({
    "eq-bank": z.object({ alertAccountId: z.string().min(1) }),
  }),
});

export type PurchaseConfig = z.infer<typeof purchaseSource> & {
  // Mail sent or delivered before this moment belongs to the previous importer.
  receivedSince: Date;
};

export interface PendingPurchase {
  /** Original RFC Message-ID without angle brackets. */
  messageId: string;
  bank: "bmo" | "rogers-bank" | "eq-bank";
  accountId: string;
  date: string;
  amountMilliunits: number;
  /** Bank wording for BMO and Rogers. EQ has no descriptor. */
  descriptor?: string;
}

type IssueBank = PendingPurchase["bank"] | "unknown";
interface PurchaseIssue {
  bank: IssueBank;
}
export interface PurchaseScan {
  counts: Record<
    "written" | "duplicate" | "held" | "ignored" | "oversized",
    number
  >;
  issues: PurchaseIssue[];
}
type Decision =
  | { kind: "ignored" }
  | { kind: "held"; bank?: IssueBank }
  | { kind: "pending"; purchase: PendingPurchase; sent: number };

const prefix = "incoming/";
const maxBytes = 5 * 1024 * 1024;
const stateTag = "bank-bridge-purchase";
const bankTag = "bank-bridge-purchase-bank";
const amount = String.raw`(?<amount>(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2})`;
const bmo = new RegExp(
  String.raw`Amount: \$${amount} Credit card: Ending in (?<last4>\d{4}) ` +
    String.raw`At: (?<descriptor>.+?) Sign in to review`,
  "g",
);
const rogers = new RegExp(
  String.raw`\$${amount} on (?<date>[A-Z][a-z]{2} \d{2}, \d{4}) ` +
    String.raw`on your credit card ending in (?<last4>\d{4})\. ` +
    String.raw`Details: (?<descriptor>.+?)\. https?:\/\/`,
  "g",
);
const eq =
  /A \$(?<amount>\d+\.\d{2}) purchase has been made on your EQ Bank Card\./g;

// mailparser merges repeated headers and substitutes the current time for a bad Date.
function header(
  mail: ParsedMail,
  name: string,
  first = false,
): string | undefined {
  const lines = mail.headerLines.filter((line) => line.key === name);
  if (!first && lines.length !== 1) return;
  const line = lines[0]?.line;
  return line
    ?.slice(line.indexOf(":") + 1)
    .replace(/\r?\n[ \t]+/g, " ")
    .trim();
}

function verifiedSender(mail: ParsedMail): string | undefined {
  if (!header(mail, "from") || mail.from?.value.length !== 1) return;
  const sender = mail.from.value[0]?.address?.toLowerCase();
  if (!sender || !/^[^@\s]+@[^@\s]+$/.test(sender)) return;
  // SES prepends its own results. A later header can be supplied by the sender.
  const [service, ...results] = (
    header(mail, "authentication-results", true) ?? ""
  )
    .toLowerCase()
    .split(";")
    .map((value) => value.trim().replace(/\s+/g, " "));
  const dmarc = results.filter((result) => /^dmarc\s*=/.test(result));
  if (
    service === "amazonses.com" &&
    dmarc.length === 1 &&
    dmarc[0] === "dmarc=pass header.from=" + sender.split("@")[1]
  )
    return sender;
}

function cardDate(value: string) {
  const date = new Date(value + " 00:00:00 GMT");
  // Date parsing rolls Nov 31 over to Dec 1, so the stated date must round-trip.
  const utc = date.toUTCString();
  if (
    utc.slice(8, 11) + " " + utc.slice(5, 7) + ", " + utc.slice(12, 16) ===
    value
  )
    return date.toISOString().slice(0, 10);
}

function classify(mail: ParsedMail, config: PurchaseConfig): Decision {
  const sender = verifiedSender(mail);
  if (!sender || !header(mail, "subject")) return { kind: "ignored" };
  const isEQ = sender === "alert@eqbank.ca";
  const routes = config.email.filter(
    (row) =>
      row.emailAddress.toLowerCase() === sender &&
      row.emailSubject === mail.subject &&
      (!row.bank || row.bank === "bmo" || row.bank === "rogers-bank"),
  );
  if (
    isEQ
      ? mail.subject !== "Purchase made on your EQ Bank Card"
      : !routes.length
  )
    return { kind: "ignored" };

  const text = (mail.text ?? "").replace(/\s+/g, " ").trim();
  const layouts = isEQ
    ? ([["eq-bank", eq]] as const)
    : ([
        ["bmo", bmo],
        ["rogers-bank", rogers],
      ] as const);
  const matches = layouts.flatMap(([bank, pattern]) =>
    Array.from(text.matchAll(pattern), (match) => ({
      bank,
      fields: match.groups,
    })),
  );
  const [match] = matches;
  const fields = match?.fields;
  if (matches.length !== 1 || !match || !fields?.amount) {
    console.error(
      "Purchase alert from " + sender + " has an unrecognized format",
    );
    const bank = isEQ ? "eq-bank" : routes[0]?.bank;
    const known =
      bank === "bmo" || bank === "rogers-bank" || bank === "eq-bank";
    const unambiguous = known && routes.every((route) => route.bank === bank);
    return { kind: "held", bank: unambiguous ? bank : "unknown" };
  }

  const { bank } = match;
  const messageId = /^<([^<>\s]+)>$/.exec(
    header(mail, "message-id") ?? "",
  )?.[1];
  const sent = Date.parse(header(mail, "date") ?? "");
  const milliunits = Number(fields.amount.replace(/[,.]/g, "")) * 10;
  if (
    !messageId ||
    !Number.isFinite(sent) ||
    !Number.isSafeInteger(milliunits) ||
    milliunits <= 0
  )
    return { kind: "held", bank };
  let accountId: string | undefined;
  let date = halifaxDate(new Date(sent));
  if (bank === "eq-bank") {
    accountId = config.banks["eq-bank"]?.alertAccountId;
  } else {
    const targets = routes.filter(
      (row) =>
        (!row.bank || row.bank === bank) &&
        row.last4.includes(fields.last4 ?? ""),
    );
    if (targets.length === 1) accountId = targets[0]?.ynabAccountId;
    if (bank === "rogers-bank") {
      const stated = cardDate(fields.date ?? "");
      if (!stated) return { kind: "held", bank };
      date = stated;
    }
  }
  if (!accountId?.trim()) return { kind: "held", bank };
  const purchase: PendingPurchase = {
    messageId,
    bank,
    accountId,
    date,
    amountMilliunits: -milliunits,
  };
  if (bank !== "eq-bank") purchase.descriptor = fields.descriptor;
  return { kind: "pending", purchase, sent };
}

function issueFrom(tags: Tag[]): PurchaseIssue | undefined {
  const bank = tags.find((tag) => tag.Key === bankTag)?.Value;
  if (
    bank === "bmo" ||
    bank === "rogers-bank" ||
    bank === "eq-bank" ||
    bank === "unknown"
  )
    return { bank };
}

/**
 * One scan lists, classifies, posts and tags. Mail without the state tag is handled once and
 * then tagged; the tags are the only record, so a restart loses nothing but the caches below.
 */
export function purchaseScanner(
  config: PurchaseConfig,
  s3: S3Client,
  writePending: (purchase: PendingPurchase) => Promise<void>,
) {
  const Bucket = config.bucket;
  // Alerts the owner has to look at, keyed by S3 key.
  const issues = new Map<string, PurchaseIssue | undefined>();
  const written = new Set<string>();

  async function handle(
    Key: string,
    received: Date,
    size: number,
    counts: PurchaseScan["counts"],
  ) {
    const tags =
      (await s3.send(new GetObjectTaggingCommand({ Bucket, Key }))).TagSet ??
      [];
    const state = tags.find((tag) => tag.Key === stateTag)?.Value;
    if (state) {
      issues.set(Key, state === "held" ? issueFrom(tags) : undefined);
      return;
    }
    if (size > maxBytes) {
      counts.oversized++;
      return;
    }
    async function tag(
      value: "written" | "duplicate" | "held" | "ignored",
      bank?: IssueBank,
    ) {
      const added = [
        { Key: stateTag, Value: value },
        ...(bank ? [{ Key: bankTag, Value: bank }] : []),
      ];
      await s3.send(
        new PutObjectTaggingCommand({
          Bucket,
          Key,
          Tagging: { TagSet: [...tags, ...added] },
        }),
      );
      issues.set(Key, bank ? { bank } : undefined);
      counts[value]++;
    }
    const object = await s3.send(new GetObjectCommand({ Bucket, Key }));
    // Body is present on a successful GetObject
    const raw = await object.Body!.transformToByteArray();
    const mail = await simpleParser(Buffer.from(raw), {
      skipImageLinks: true,
      skipTextToHtml: true,
    });
    const decision = classify(mail, config);
    if (decision.kind === "ignored") return tag("ignored");
    if (decision.kind === "held") return tag("held", decision.bank);
    if (
      decision.sent < config.receivedSince.getTime() ||
      received < config.receivedSince
    )
      return tag("held");
    if (written.has(decision.purchase.messageId)) return tag("duplicate");
    await writePending(decision.purchase);
    written.add(decision.purchase.messageId);
    await tag("written");
  }

  return async function scan(): Promise<PurchaseScan> {
    const counts = {
      written: 0,
      duplicate: 0,
      held: 0,
      ignored: 0,
      oversized: 0,
    };
    const listed = new Set<string>();
    const pages = paginateListObjectsV2(
      { client: s3 },
      { Bucket, Prefix: prefix },
    );
    for await (const page of pages) {
      for (const { Key, LastModified, Size } of page.Contents ?? []) {
        if (!Key || !LastModified || Size === undefined)
          throw new Error("Incomplete S3 listing");
        if (Key === prefix) continue;
        listed.add(Key);
        if (!issues.has(Key)) {
          await handle(Key, LastModified, Size, counts);
        }
      }
    }
    for (const key of issues.keys()) if (!listed.has(key)) issues.delete(key);
    return {
      counts,
      issues: [...issues.values()].filter((issue) => issue !== undefined),
    };
  };
}
