import { z } from "zod";
import { milliunits } from "../money.ts";

export const signInResult = z.object({
  VerifyCredentialRs: z.object({
    BodyRs: z.object({
      mfaAction: z.string(),
      isOTPSignIn: z.enum(["Y", "N"]),
    }),
  }),
});

export const product = z.object({
  productName: z.string().optional(),
  accountNumber: z.string().min(1),
  accountIndex: z.int().nonnegative().optional(),
  accountType: z.string(),
});
const group = z.object({ products: z.array(product).optional() });
const summaryBody = z.object({
  categories: z.array(group.extend({ categories: z.array(group).optional() })),
});
// getMySummary responds with GetMySummaryRs; initCDBSession responds with InitCDBSessionRs.
export const summary = z.union([
  z
    .object({ GetMySummaryRs: z.object({ BodyRs: summaryBody }) })
    .transform((value) => value.GetMySummaryRs.BodyRs),
  z
    .object({
      InitCDBSessionRs: z.object({
        BodyRs: z.object({ mySummary: summaryBody }),
      }),
    })
    .transform((value) => value.InitCDBSessionRs.BodyRs.mySummary),
]);

const description = z
  .string()
  .transform((value) => value.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1));
export const bankResponse = z.object({
  GetBankAccountDetailsRs: z.object({
    BodyRs: z.object({
      bankAccountTransactions: z.array(
        z.object({
          txnDate: z.iso.date(),
          descr: z.string().nullish(),
          code: z.string().optional(),
          txnAmount: z
            .string()
            .regex(/^-?\d+(\.\d{1,3})?$/)
            .transform((value) => milliunits(value)),
        }),
      ),
    }),
  }),
});
export const cardResponse = z.object({
  accountDetails: z.object({
    accountDetail: z.object({ accountNumber: z.string() }),
  }),
  postedTransactions: z.object({
    moreRecords: z.literal(false),
    transactions: z.array(
      z.object({
        txnIndicator: z.enum(["CR", "DR"]),
        txnDate: z.iso.date(),
        postDate: z.iso.date(),
        descr: description,
        amount: z
          .string()
          .regex(/^\d+(?:\.\d{1,3})?$/)
          .transform((value) => milliunits(value)),
      }),
    ),
  }),
});

export const bankRequest = z.object({
  GetBankAccountDetailsRq: z.object({
    BodyRq: z.object({
      accountIndex: z.string(),
      filterFromDate: z.string(),
      filterToDate: z.string(),
    }),
  }),
});
export const cardRequest = z.object({
  accountIndex: z.string(),
  fromDate: z.string(),
  toDate: z.string(),
});
