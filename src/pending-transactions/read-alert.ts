// Reads one purchase alert email: verify the sender, pick the account, ask the model for amount and merchant, check the answer.
import { simpleParser, type ParsedMail } from "mailparser";
import { z } from "zod";
import { askModel, BadModelAnswer, ModelRequestFailed, type Model } from "../shared/ai.ts";
import { halifaxDate, halifaxWindow } from "../shared/dates.ts";
import type { PendingTransaction } from "../shared/sync-result.ts";
import type { Config } from "./config.ts";

type Bank = PendingTransaction["bank"];
// "unknown" when the email could belong to more than one bank.
export type IssueBank = Bank | "unknown";

export type Alert =
  | { kind: "ignored" }
  // Without a bank the owner is not shown an issue.
  | { kind: "held"; reason: string; bank?: IssueBank }
  // The model could not be reached; leave the email for the next scan.
  | { kind: "retry"; reason: string }
  | { kind: "pending"; transaction: PendingTransaction };

type Route = {
  bank: Bank;
  accountId: string;
  sender: string;
  subject: string;
  last4: string[];
};

export function parseEmail(raw: Buffer) {
  return simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
}

export async function readAlert(
  email: ParsedMail,
  config: Config,
  model: Model,
): Promise<Alert> {
  const sender = verifiedSender(email);
  if (!sender || !header(email, "subject")) return { kind: "ignored" };
  const routes = allRoutes(config).filter(
    (route) => route.sender === sender && route.subject === email.subject,
  );
  if (!routes.length) return { kind: "ignored" };
  const bank = commonBank(routes);

  const messageId = /^<([^<>\s]+)>$/.exec(header(email, "message-id") ?? "")?.[1];
  if (!messageId) return { kind: "held", reason: "no single Message-ID", bank };
  const sent = new Date(header(email, "date") ?? "");
  if (Number.isNaN(sent.getTime()))
    return { kind: "held", reason: "no valid Date header", bank };
  if (sent < config.handoffAt)
    return { kind: "held", reason: "sent before MAIL_HANDOFF_AT" };

  // Only EQ's alert is routed without card digits; a card route with none can never match.
  if (!routes.some((route) => route.bank === "eq-bank" || route.last4.length))
    return { kind: "held", reason: "no route lists the card's last 4 digits", bank };

  // mailparser turns an HTML-only email into text.
  const text = (email.text ?? "").replace(/\s+/g, " ").trim();

  let answer: Answer;
  try {
    answer = await askModel(model, {
      name: "merchant_amount",
      instructions: instructions(config.paymentProcessors),
      input: text,
      jsonSchema,
      answer: answerSchema,
      timeoutMs: 30_000,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (worthRetrying(error)) return { kind: "retry", reason };
    return { kind: "held", reason, bank };
  }

  // The card's last 4 digits pick the account. The model reads them, so they must be
  // written in the email; EQ Bank's single alert account needs none.
  const last4 = answer.cardLast4;
  const cardInEmail = last4 !== null && hasCardNumber(text, last4);
  const matches = routes.filter(
    (route) =>
      route.bank === "eq-bank" || (cardInEmail && route.last4.includes(last4)),
  );
  const [route] = matches;
  if (matches.length !== 1 || !route)
    return { kind: "held", reason: "matches " + matches.length + " accounts", bank };

  // The model can misread or invent an amount, so it must be written in the email.
  if (!hasNumber(withoutThousandsCommas(text), answer.amount))
    return { kind: "held", reason: "the model's amount is not in the email", bank: route.bank };
  const milliunits = Number(answer.amount.replace(".", "")) * 10;
  if (milliunits === 0) return { kind: "held", reason: "the amount is zero", bank: route.bank };

  const transaction: PendingTransaction = {
    messageId,
    bank: route.bank,
    accountId: route.accountId,
    date: transactionDate(route.bank, answer.date, sent),
    amountMilliunits: -milliunits,
  };
  const merchant = answer.merchant.trim();
  if (merchant) transaction.merchant = merchant;
  return { kind: "pending", transaction };
}

// The email routes from PURCHASE_CONFIG, plus EQ Bank's fixed alert.
function allRoutes(config: Config): Route[] {
  const routes: Route[] = config.email.flatMap((row) => {
    // Rows carried over from the Go importer have no bank; those are BMO cards.
    const bank = row.bank ?? "bmo";
    if (bank !== "bmo" && bank !== "rogers-bank") return [];
    return {
      bank,
      accountId: row.ynabAccountId,
      sender: row.emailAddress.toLowerCase(),
      subject: row.emailSubject,
      last4: row.last4,
    };
  });
  routes.push({
    bank: "eq-bank",
    accountId: config.banks["eq-bank"].alertAccountId,
    sender: "alert@eqbank.ca",
    subject: "Purchase made on your EQ Bank Card",
    last4: [],
  });
  return routes;
}

function commonBank(routes: Route[]): IssueBank {
  const banks = new Set(routes.map((route) => route.bank));
  const [bank] = banks;
  return banks.size === 1 && bank ? bank : "unknown";
}

// The prompt from the Go importer.
function instructions(paymentProcessors: string[]) {
  const prompt = "Extract the amount and merchant from the credit card alert.";
  if (!paymentProcessors.length) return prompt;
  return (
    prompt +
    " " +
    paymentProcessors.join(", ") +
    " are payment processors, not merchants. Do not include them in the merchant."
  );
}

const jsonSchema = {
  type: "object",
  properties: {
    amount: {
      type: "string",
      description: "The amount charged, like 1234.56, without a dollar sign or commas",
    },
    merchant: {
      type: "string",
      description: "Empty when the alert names no merchant",
    },
    date: {
      type: ["string", "null"],
      description: "The transaction date as YYYY-MM-DD when the alert states one, otherwise null",
    },
    cardLast4: {
      type: ["string", "null"],
      description:
        "The last 4 digits of the card as written in the alert, like 1234, or null when the alert shows none",
    },
  },
  required: ["amount", "merchant", "date", "cardLast4"],
  additionalProperties: false,
};

const answerSchema = z.object({
  amount: z.string().regex(/^\d{1,7}\.\d{2}$/),
  merchant: z.string(),
  // A date the model got wrong is not worth holding the email for.
  date: z.iso.date().nullable().catch(null),
  // Anything but 4 digits matches no card.
  cardLast4: z.string().regex(/^\d{4}$/).nullable().catch(null),
});
type Answer = z.infer<typeof answerSchema>;

// A 429 or 5xx reply is worth retrying, as is any other plain error (a network failure or timeout).
function worthRetrying(error: unknown) {
  if (error instanceof ModelRequestFailed)
    return error.status === 429 || error.status >= 500;
  return error instanceof Error && !(error instanceof BadModelAnswer);
}

// True when `number` appears in the text on its own, not as part of a longer number.
function hasNumber(text: string, number: string) {
  const escaped = number.replace(".", "\\.");
  return new RegExp(String.raw`(?<![\d.])` + escaped + String.raw`(?!\d)`).test(text);
}

// True when the card digits appear as a number of their own: not part of a longer number,
// an amount like 1234.56, or a figure like 1,234.
function hasCardNumber(text: string, last4: string) {
  return new RegExp(String.raw`(?<![\d.,])` + last4 + String.raw`(?![\d]|[.,]\d)`).test(text);
}

function withoutThousandsCommas(text: string) {
  return text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
}

// Rogers alerts state the purchase date; it is used when it falls in the 31 days before the
// email was sent. Other alerts are dated by when the email was sent, in Halifax.
function transactionDate(bank: Bank, stated: string | null, sent: Date) {
  const { fromDate, toDate } = halifaxWindow(31, sent);
  if (bank === "rogers-bank" && stated && stated >= fromDate && stated <= toDate)
    return stated;
  return halifaxDate(sent);
}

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
