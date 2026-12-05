// The raw JSON Tangerine's API returns, as Zod schemas. Amounts and ids stay strings here.
import { z } from "zod";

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
  posted_date: z.iso.datetime({ local: true }),
  amount: z.string(),
  originalAmount: z.string(),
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

// A failed sign-in step names its reason; a successful one has no errorCode.
export const signInFailure = z.object({ errorCode: z.string() });
