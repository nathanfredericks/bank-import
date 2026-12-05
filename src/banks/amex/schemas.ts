import { z } from "zod";
import { milliunits } from "../money.ts";

const key = z.string().min(1);

export const card = z.object({
  account_key: key,
  account_token: key,
  is_partial_data: z.literal(false),
  account: z.object({ relationship: z.literal("BASIC") }),
  status: z.object({ account_status: z.tuple([z.literal("Active")]) }),
  profile: z.object({ country: z.literal("CA") }),
  platform: z.object({ market_name: z.literal("Canada") }),
});

export const discovery = z.object({
  modules: z.object({
    "axp-myca-root": z.object({
      products: z.object({ registry: z.object({ loaded: z.literal(true) }) }),
      resources: z.object({
        memberProductsV2: z.object({
          items: z.record(
            z.string(),
            z.object({ accounts: z.array(card).nonempty() }),
          ),
        }),
      }),
    }),
  }),
});

const transactionAmount = z.object({
  currency: z.literal("CAD"),
  amount: z.string().transform((value) => milliunits(value, 2)),
});

const row = z
  .object({
    identifier: key,
    chargeDate: z.iso.date(),
    postDate: z.iso.date(),
    displayDescription: z.string().min(1),
    status: z.literal("posted"),
    type: z.enum(["CREDIT", "DEBIT"]),
    supplementaryDigits: z.literal("00"),
    transactionAmount,
  })
  // Credits are negative amounts and debits are positive ones.
  .refine(({ type, transactionAmount: { amount } }) =>
    type === "CREDIT" ? amount <= 0 : amount >= 0,
  );

export const activityPage = z.object({
  member: z.object({
    accountKey: key,
    accountToken: key,
    startDateForSearch: z.iso.date(),
    basic: z.literal(true),
  }),
  activityData: z.object({
    view: z.literal("DATE_RANGE"),
    pagination: z.object({ offset: z.int().positive(), limit: z.literal(100) }),
    totalTransactionCount: z.int().nonnegative(),
    data: z.array(z.object({ transactions: z.array(row) })),
  }),
});
