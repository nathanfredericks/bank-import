import { z } from "zod";
import { BankReadError } from "../Bank.ts";
import { milliunits } from "../money.ts";

// Amounts and ids arrive as JSON numbers; reading their source text avoids float rounding.
export function parseTangerineJson(text: string): unknown {
  return JSON.parse(
    text,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (
        typeof value !== "number" ||
        !["amount", "originalAmount", "id"].includes(key)
      ) {
        return value;
      }
      if (context?.source === undefined) {
        throw new BankReadError(
          "Tangerine requires lossless JSON number parsing",
        );
      }
      return context.source;
    },
  );
}

const decimal = z.string().transform((value) => milliunits(value, 2));
const status = z.object({
  response_status: z.object({ status_code: z.literal("SUCCESS") }),
  restrictions: z.array(z.unknown()).max(0),
});

export const accountSummary = status.extend({
  accounts: z
    .array(
      z.object({ number: z.string().min(1), currency_type: z.literal("CAD") }),
    )
    .nonempty(),
});

const transaction = z.object({
  id: z.string().regex(/^\d+$/),
  account_id: z.string().min(1),
  posted_date: z.iso
    .datetime({ local: true })
    .transform((value) => value.slice(0, 10)),
  amount: decimal,
  originalAmount: decimal,
  description: z.string().min(1),
  status: z.literal("POSTED"),
  // null for an ordinary transaction, false for a split parent, true for its children
  is_split_child: z.boolean().nullable(),
  parent_transaction_id: z.string(),
});

export const activityPage = status.extend({
  meta: z.object({ totalCount: z.int().nonnegative() }),
  transactions: z.array(transaction),
});
