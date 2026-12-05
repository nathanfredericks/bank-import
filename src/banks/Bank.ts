import { createHash } from "node:crypto";
import { v5 } from "uuid";

export class BankReadError extends Error {}

export function accountId(number: string) {
  // Persisted in existing YNAB account notes.
  return v5(number, "f47ac10b-58cc-4372-a567-0e02b2c3d479");
}

export function hashedImportId(
  prefix: "AMX" | "TNG",
  account: string,
  bankId: string,
) {
  const digest = createHash("sha256")
    .update(account + "\n" + bankId)
    .digest("hex");
  return prefix + ":" + digest.slice(0, 32);
}

// Transactions with the same amount and date are numbered in the order read.
export function occurrenceImportId(
  counts: Map<string, number>,
  amountMilliunits: number,
  date: string,
) {
  const key = amountMilliunits + ":" + date;
  const occurrence = (counts.get(key) ?? 0) + 1;
  counts.set(key, occurrence);
  return "YNAB:" + key + ":" + occurrence;
}
