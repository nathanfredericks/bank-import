// The raw JSON NBDB's portfolio API and its Okta sign-in return, as Zod schemas.
import { z } from "zod";

export const portfolioSummary = z.object({
  data: z.object({
    portfolioSummaryList: z.tuple([
      z.object({
        accountSummaries: z
          .array(
            z.object({
              acctNo: z.string().min(1),
              accountSummaryEvalByCurrency: z.object({
                CAD: z.object({ total: z.number() }),
              }),
            }),
          )
          .nonempty(),
      }),
    ]),
  }),
});

// Okta answers sign-in and verification with an error code or a status.
export const oktaResult = z.union([
  z.object({ errorCode: z.string() }),
  z.object({ status: z.string() }),
]);
