import { createHash } from "node:crypto";
import { z } from "zod";
import type { PostedSnapshot } from "../../ynab/plan.ts";
import { accountId, BankReadError } from "../Bank.ts";
import { milliunits } from "../money.ts";
import type { cardPage, personalResponse } from "./schemas.ts";

type PersonalRows = z.output<typeof personalResponse>["Data"]["Transaction"];
type CardPages = z.output<typeof cardPage>[];
type Input = {
  startDate: string;
  endDate: string;
  personal: { accountNumber: string; transactions: PersonalRows };
  card: { accountNumber: string; pages: CardPages };
};

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function eqImportId(account: string, identity: string) {
  return "EQ:" + hash(`tx#${account}#${hash(identity)}`).slice(0, 32);
}

function personalTransactions(input: Input, account: string) {
  return input.personal.transactions
    .filter(
      (row) =>
        row.BookingDateTime >= input.startDate &&
        row.BookingDateTime <= input.endDate,
    )
    .map((row) => ({
      importId: eqImportId(account, row.TransactionId),
      date: row.BookingDateTime,
      amountMilliunits:
        row.CreditDebitIndicator === "Debit" && row.Amount.Amount !== 0
          ? -row.Amount.Amount
          : row.Amount.Amount,
      description: row.TransactionInformation,
    }));
}

function cardTransactions(input: Input, account: string) {
  const { pages } = input.card;
  const [first] = pages;
  if (
    first?.pageCount !== pages.length ||
    pages.some(
      (page, index) =>
        page.page !== index + 1 || page.pageCount !== first.pageCount,
    )
  ) {
    throw new BankReadError("Incomplete EQ card pages");
  }
  const transactions = [];
  const occurrences = new Map<string, number>();
  for (const row of pages.flatMap((page) => page.transactions)) {
    const date = row.bookingDateTime.slice(0, 10);
    if (date < input.startDate || date > input.endDate) continue;
    // Rows without a transactionId are identified by a hash of their content, numbered
    // for repeats. The serialization must not change: it fixes the existing import IDs.
    const charge = row.chargeAmount;
    const seed = JSON.stringify([
      row.bookingDateTime.toWellFormed(),
      row.transactionInformation,
      charge
        ? {
            amount: charge.amount ?? null,
            currencyCd: charge.currencyCd ?? null,
          }
        : null,
      { amount: row.amount.amount, currencyCd: row.amount.currencyCd },
    ])
      .replaceAll("\u2028", "\\u2028")
      .replaceAll("\u2029", "\\u2029");
    const occurrence = (occurrences.get(seed) ?? 0) + 1;
    occurrences.set(seed, occurrence);
    // Pending rows still take an occurrence number so a posted row keeps its ID after settling.
    if (row.status === "PENDING") continue;
    transactions.push({
      importId: eqImportId(
        account,
        row.transactionId ?? hash(`${seed}:${occurrence}`),
      ),
      date: z.iso.date().parse(date),
      amountMilliunits: milliunits(row.amount.amount),
      description: row.transactionInformation,
    });
  }
  return transactions;
}

/** expectedIds holds the personal account's ID first and the card account's ID second. */
export function buildSnapshot(input: Input, expectedIds: string[]) {
  const personal = accountId(input.personal.accountNumber);
  const card = accountId(input.card.accountNumber);
  if (
    personal === card ||
    expectedIds.length !== 2 ||
    personal !== expectedIds[0] ||
    card !== expectedIds[1]
  ) {
    throw new BankReadError("Unexpected EQ account");
  }
  return {
    kind: "posted",
    accounts: [
      { id: personal, transactions: personalTransactions(input, personal) },
      { id: card, transactions: cardTransactions(input, card) },
    ],
  } satisfies PostedSnapshot;
}
