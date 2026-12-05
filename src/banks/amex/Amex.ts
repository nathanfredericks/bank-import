import transit from "transit-js";
import { z } from "zod";
import { accountId, BankReadError, hashedImportId } from "../Bank.ts";
import { activityPage, discovery, type card } from "./schemas.ts";

export type AmexCard = z.infer<typeof card>;
export type AmexPage = z.infer<typeof activityPage>;

const pageSize = 100;
const unreadable = () => new BankReadError("Unreadable Amex discovery state");

function pairs(value: unknown) {
  const entries = z.array(z.unknown()).parse(value);
  if (entries.length % 2) throw unreadable();
  const result: Record<string, unknown> = Object.create(null);
  for (let index = 0; index < entries.length; index += 2) {
    const key = entries[index];
    if (typeof key !== "string" || Object.hasOwn(result, key))
      throw unreadable();
    result[key] = entries[index + 1];
  }
  return result;
}

// The page embeds its state as a JSON string of Transit data. Decode it; never run the script.
export function initialState(html: string): unknown {
  const scripts = [
    ...html.matchAll(
      /<script\b[^>]*\bid=["']initial-state["'][^>]*>([\s\S]*?)<\/script>/g,
    ),
  ];
  const body = scripts.length === 1 ? scripts[0]?.[1] : undefined;
  const assignments =
    body === undefined
      ? []
      : [
          ...body.matchAll(
            /window\.__INITIAL_STATE__\s*=\s*("(?:[^"\\]|\\.)*")\s*;/g,
          ),
        ];
  const literal = assignments.length === 1 ? assignments[0]?.[1] : undefined;
  if (literal === undefined) throw unreadable();
  return transit
    .reader("json", {
      handlers: { iM: pairs, iL: (value) => value },
      mapBuilder: {
        init: () => Object.create(null),
        add: (map, key, value) => {
          if (typeof key !== "string" || Object.hasOwn(map, key))
            throw unreadable();
          map[key] = value;
          return map;
        },
        finalize: (map) => map,
      },
    })
    .read(z.string().parse(JSON.parse(literal)));
}

export function validateCards(state: unknown, expectedIds: string[]) {
  const products = Object.values(
    discovery.parse(state).modules["axp-myca-root"].resources.memberProductsV2
      .items,
  );
  const [product, ...others] = products;
  if (!product || others.length)
    throw new BankReadError("Ambiguous Amex account discovery");
  const cards = product.accounts;
  const ids = cards.map((candidate) => accountId(candidate.account_key));
  if (
    ids.length !== expectedIds.length ||
    new Set(ids).size !== ids.length ||
    new Set(cards.map((candidate) => candidate.account_token)).size !==
      cards.length ||
    ids.some((id) => !expectedIds.includes(id))
  ) {
    throw new BankReadError("Unexpected Amex account set");
  }
  return cards;
}

export function readCard(
  card: AmexCard,
  pages: AmexPage[],
  start: string,
  end: string,
) {
  const [first] = pages;
  if (!first) throw new BankReadError("Missing Amex activity");
  const total = first.activityData.totalTransactionCount;
  const pageRows = pages.map((page) =>
    page.activityData.data.flatMap((group) => group.transactions),
  );
  const rows = pageRows.flat();
  if (
    rows.length !== total ||
    new Set(rows.map((row) => row.identifier)).size !== rows.length
  ) {
    throw new BankReadError("Incomplete Amex activity");
  }
  for (const [index, page] of pages.entries()) {
    const { member, activityData } = page;
    if (
      member.accountKey !== card.account_key ||
      member.accountToken !== card.account_token ||
      member.startDateForSearch > start ||
      activityData.pagination.offset !== index * pageSize + 1 ||
      activityData.totalTransactionCount !== total ||
      pageRows[index]?.length !== Math.min(pageSize, total - index * pageSize)
    ) {
      throw new BankReadError("Unexpected Amex activity window or identity");
    }
  }
  const id = accountId(card.account_key);
  const transactions = rows.map((row) => {
    if (row.chargeDate < start || row.chargeDate > end || row.postDate > end) {
      throw new BankReadError("Unexpected Amex posted transaction");
    }
    return {
      importId: hashedImportId("AMX", id, row.identifier),
      date: row.chargeDate,
      amountMilliunits: -row.transactionAmount.amount || 0,
      description: row.displayDescription,
    };
  });
  return { id, transactions };
}
