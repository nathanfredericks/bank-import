import type { z } from "zod";
import { accountId, occurrenceImportId } from "../Bank.ts";
import { decode } from "../reader-page.ts";
import { incomplete } from "../connection-errors.ts";
import { bankResponse, cardResponse, product, summary } from "./schemas.ts";

export function linkedAccounts(body: unknown, ids: string[]) {
  return decode(() => {
    // BMO's summary mapper uses accountIndex ?? the product's index within its own group.
    const indexed = (products: z.infer<typeof product>[] = []) =>
      products.map((candidate, index) => ({
        ...candidate,
        accountIndex: candidate.accountIndex ?? index,
      }));
    const all = summary
      .parse(body)
      .categories.flatMap((category) => [
        ...indexed(category.products),
        ...(category.categories ?? []).flatMap((group) =>
          indexed(group.products),
        ),
      ]);
    return ids.map((id) => {
      const [match, ...duplicates] = all.filter(
        (candidate) => accountId(candidate.accountNumber) === id,
      );
      const name = match?.productName?.trim();
      if (!match || duplicates.length || !name) incomplete();
      if (!/^[\d -]+$/.test(match.accountNumber)) incomplete();
      if (!["BANK_ACCOUNT", "CREDIT_CARD"].includes(match.accountType))
        incomplete();
      if (
        all.some(
          (other) =>
            other !== match &&
            other.accountIndex === match.accountIndex &&
            other.accountType === match.accountType,
        )
      )
        incomplete();
      const number = match.accountNumber.replace(/[ -]/g, "");
      if (number.length < 4) incomplete();
      return {
        id,
        name,
        number,
        lastFour: number.slice(-4),
        index: match.accountIndex,
        card: match.accountType === "CREDIT_CARD",
      };
    });
  });
}
export type Account = ReturnType<typeof linkedAccounts>[number];

type Row = { date: string; amountMilliunits: number; description: string };

// BMO leaves interest rows blank with code IN; other blank rows are branch transactions.
function bankDescription(
  descr: string | null | undefined,
  code: string | undefined,
) {
  if (descr === "" && code === "IN") return "Interest";
  return (descr?.trim() ? descr : "Branch transaction")
    .replace(/\s+/g, " ")
    .trim();
}

export function bankRows(text: string): Row[] {
  return decode(() => {
    const body = bankResponse.parse(JSON.parse(text)).GetBankAccountDetailsRs
      .BodyRs;
    return body.bankAccountTransactions.map((row) => ({
      date: row.txnDate,
      amountMilliunits: row.txnAmount,
      description: bankDescription(row.descr, row.code),
    }));
  });
}

function keepAmountDigits(
  key: string,
  value: unknown,
  context?: { source?: string },
) {
  return key === "amount" && typeof value === "number"
    ? context?.source
    : value;
}

export function cardRows(text: string, account: Account): Row[] {
  return decode(() => {
    // The page sends amounts as JSON numbers or strings; keep the digits as written.
    const body = cardResponse.parse(JSON.parse(text, keepAmountDigits));
    const number = body.accountDetails.accountDetail.accountNumber.replace(
      /[ -]/g,
      "",
    );
    if (number !== account.number) incomplete();
    return body.postedTransactions.transactions.map((row) => {
      const credit = row.txnIndicator === "CR";
      return {
        date: credit ? row.postDate : row.txnDate,
        amountMilliunits: (credit ? row.amount : -row.amount) || 0,
        description: row.descr,
      };
    });
  });
}

export function transactions(rows: Row[], from: string, to: string) {
  const counts = new Map<string, number>();
  return rows
    .filter((row) => row.date >= from && row.date <= to)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((row) => ({
      ...row,
      importId: occurrenceImportId(counts, row.amountMilliunits, row.date),
    }));
}
