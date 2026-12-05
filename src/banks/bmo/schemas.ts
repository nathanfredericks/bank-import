// The raw JSON BMO's site sends and receives, as Zod schemas. Amounts stay strings here.
import { z } from "zod";

const isoDate = z.iso.date();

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

export const bankResponse = z.object({
  GetBankAccountDetailsRs: z.object({
    BodyRs: z.object({
      bankAccountTransactions: z.array(
        z.object({
          txnDate: isoDate,
          descr: z.string().nullish(),
          code: z.string().optional(),
          txnAmount: z.string(),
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
        txnDate: isoDate,
        postDate: isoDate,
        descr: z.string(),
        // Unsigned; txnIndicator gives the direction.
        amount: z.string(),
      }),
    ),
  }),
});

// What the account page asked BMO for, checked before its activity is used.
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
