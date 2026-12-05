import { z } from "zod";
import { milliunits } from "../money.ts";

// Keeps the decimal spelling of unquoted JSON numbers; a float would round it.
export function parseBankJson(text: string): unknown {
  return JSON.parse(
    text,
    (key: string, value: unknown, context?: { source?: string }) =>
      key === "value" && typeof value === "number" ? context?.source : value,
  );
}

const money = z.string().transform((value) => milliunits(value));

export const detailResponse = z.object({
  accountDetail: z.object({ accountId: z.string().regex(/^\d+$/) }),
});

export const activityResponse = z.object({
  activitySummary: z.object({
    totalCount: z.number().int().nonnegative().safe(),
    hasError: z.literal(false),
    // Pending activity has no postedDate and is not imported.
    activities: z.array(
      z.object({ postedDate: z.string().nullish() }).passthrough(),
    ),
  }),
});

export const postedRow = z.object({
  date: z.string(),
  postedDate: z.string(),
  merchant: z.object({ name: z.string().min(1) }),
  amount: z.object({ value: money }),
});

// Sign-in replies carry their own status; HTTP 401 alone cannot tell a captcha from a bad password.
export const authBody = z.object({
  status: z.number().int(),
  errorCode: z.string().optional(),
});
