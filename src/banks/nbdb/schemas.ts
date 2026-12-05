import { z } from "zod";

const total = z
  .number()
  .transform((dollars) => Math.round(dollars * 1000) || 0);

export const portfolioSummary = z.object({
  data: z.object({
    portfolioSummaryList: z.tuple([
      z.object({
        accountSummaries: z
          .array(
            z.object({
              acctNo: z.string().min(1),
              accountSummaryEvalByCurrency: z.object({
                CAD: z.object({ total }),
              }),
            }),
          )
          .nonempty(),
      }),
    ]),
  }),
});

export const oktaResult = z.union([
  z.object({ errorCode: z.string() }),
  z.object({ status: z.string() }),
]);
