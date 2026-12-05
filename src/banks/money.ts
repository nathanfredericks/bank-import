import { BankReadError } from "./Bank.ts";

export function milliunits(text: string, decimals: 2 | 3 = 3) {
  const match = new RegExp(`^(-?)(\\d+)(?:\\.(\\d{1,${decimals}}))?$`).exec(
    text,
  );
  if (!match) throw new BankReadError("Invalid amount");
  const [, sign = "", whole = "", fraction = ""] = match;
  const amount = Number(sign + whole + fraction.padEnd(3, "0"));
  if (!Number.isSafeInteger(amount)) {
    throw new BankReadError("Amount outside the supported range");
  }
  return amount || 0;
}
