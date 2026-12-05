// Dollars to YNAB milliunits without float rounding, and JSON parsing that keeps amounts as written.
import { incomplete } from "./connection-errors.ts";

export function milliunits(text: string, decimals: 2 | 3 = 3) {
  const match = new RegExp(`^(-?)(\\d+)(?:\\.(\\d{1,${decimals}}))?$`).exec(
    text,
  );
  if (!match) incomplete("Invalid amount");
  const [, sign = "", whole = "", fraction = ""] = match;
  const amount = Number(sign + whole + fraction.padEnd(3, "0"));
  if (!Number.isSafeInteger(amount)) {
    incomplete("Amount outside the supported range");
  }
  return amount;
}

// JSON.parse, except numbers under any of `keys` stay strings spelled exactly as the bank
// sent them (12.30 stays "12.30"), so milliunits() never sees a rounded float.
export function parseLosslessJson(text: string, keys: readonly string[]): unknown {
  return JSON.parse(
    text,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value !== "number" || !keys.includes(key)) return value;
      if (context?.source === undefined) {
        incomplete("This Node.js cannot read JSON numbers losslessly");
      }
      return context.source;
    },
  );
}
