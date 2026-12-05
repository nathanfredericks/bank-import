import { z } from "zod";
import { milliunits } from "../money.ts";

const accountNumber = z.string().regex(/^\d+$/);
const date = z.iso.date();
const text = z.string().transform((value) => value.toWellFormed());
const description = text.pipe(z.string().min(1));

export const accountList = z.array(z.object({ accountNumber }));

const personalRow = z.object({
  TransactionId: text.pipe(z.string().min(1)),
  Amount: z.object({
    Amount: z.string().transform((value) => milliunits(value)),
    Currency: z.literal("CAD"),
  }),
  CreditDebitIndicator: z.enum(["Credit", "Debit"]),
  Status: z.literal("Booked"),
  BookingDateTime: z
    .string()
    .transform((value) => value.slice(0, 10))
    .pipe(date),
  TransactionInformation: description,
});
export const personalResponse = z.object({
  Meta: z.object({ ListEnd: z.literal(true) }),
  Data: z.object({ Transaction: z.array(personalRow) }),
});

const cardRow = z.object({
  transactionId: text.nullish(),
  status: z.enum(["POSTED", "PENDING"]),
  bookingDateTime: z.string(),
  transactionInformation: description,
  chargeAmount: z
    .object({ amount: text.nullish(), currencyCd: text.nullish() })
    .nullish(),
  amount: z.object({ amount: z.string(), currencyCd: z.literal("CAD") }),
});
export const cardPage = z.object({
  page: z.int().min(1),
  pageCount: z.int().min(1),
  transactions: z.array(cardRow),
});
