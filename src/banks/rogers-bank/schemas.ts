// The raw JSON Rogers Bank's API returns, as Zod schemas. Amounts stay strings here.
import { z } from "zod";

export const isoDate = z.iso.date();

export const detailResponse = z.object({
  accountDetail: z.object({ accountId: z.string().regex(/^\d+$/) }),
});

const postedActivity = z.object({
  date: z.string(),
  postedDate: z.string().min(1),
  merchant: z.object({ name: z.string().min(1) }),
  amount: z.object({ value: z.string() }),
});

// Pending activity has no postedDate and is not imported.
const pendingActivity = z.object({ postedDate: z.literal("").nullish() });

export const activityResponse = z.object({
  activitySummary: z.object({
    totalCount: z.number().int().nonnegative().safe(),
    hasError: z.literal(false),
    activities: z.array(z.union([postedActivity, pendingActivity])),
  }),
});

// Sign-in replies carry their own status; HTTP 401 alone cannot tell a captcha from a bad password.
export const authBody = z.union([
  z.object({
    status: z.number().int(),
    errorCode: z.string().optional(),
  }),
  z.object({
    status: z.string(),
    errorCode: z.string().optional(),
    authenticateResponse: z
      .object({
        authenticated: z.boolean(),
        errorFound: z.boolean(),
      })
      .optional(),
  }),
]);

// The send-code reply says whether Rogers sent the code.
export const codeSentBody = z.object({
  success: z.boolean(),
  statusCode: z.union([z.number(), z.string()]),
});

// The check-code reply says whether the code was accepted.
export const codeCheckedBody = z.object({
  status: z.string(),
  validateCodeResponse: z.object({
    authenticated: z.boolean(),
    errorFound: z.boolean(),
  }),
});
