// Payee matching: clean a merchant descriptor and ask the model to pick a YNAB payee or name a new one.
import { z } from "zod";
import { askModel, type Model } from "../shared/ai.ts";
import type { Payee } from "./api.ts";

const merchantsPerCall = 20;
const callTimeoutMs = 60_000;
const totalTimeoutMs = 120_000;
const payeeNameLimit = 200;

// YNAB's own payees, which a purchase is never filed under.
const systemPayee = /^(Starting Balance|Reconciliation Balance Adjustment)$/i;

// Payment processors put their name before the merchant: "TST* PIZZA", "SQ *COFFEE".
const processorPrefix = /^.+\* |^\w+ \*(?=\S)/;

export function cleanMerchant(merchant: string, paymentProcessors: string[] = []) {
  let cleaned = merchant.replace(processorPrefix, "");
  for (const name of paymentProcessors) {
    const prefix = new RegExp("^" + escapeRegExp(name) + "(?![\\p{L}\\p{N}])[\\s*#:-]*", "iu");
    cleaned = cleaned.replace(prefix, "");
  }
  return cleaned.trim() || merchant;
}

// The payee names the model may choose from.
export function payeeCandidates(payees: Payee[], adjustmentPayeeId: string) {
  return payees
    .filter(
      (payee) =>
        !payee.deleted &&
        payee.transfer_account_id === null &&
        payee.id !== adjustmentPayeeId &&
        !systemPayee.test(payee.name),
    )
    .map((payee) => payee.name);
}

// The payee list comes first and is the same on every call, so the provider can cache it.
function instructions(payeeNames: string[]) {
  return (
    "Payees:\n" +
    payeeNames.map((name) => "* " + name).join("\n") +
    "\n\nThe input is a JSON list of merchants as a bank wrote them. For each merchant, select " +
    "the payee from the list for the same business. If no payee is the same business, create a " +
    "new payee: the business's common name in Title Case, without store numbers, locations, web " +
    "domains or legal suffixes such as Inc. Answer with one payee per merchant, in the same order."
  );
}

const answer = z.object({ payees: z.array(z.string()) });
const answerJsonSchema = {
  type: "object",
  properties: { payees: { type: "array", items: { type: "string" } } },
  required: ["payees"],
  additionalProperties: false,
};

// Returns a payee name for every merchant. When the model fails, a merchant keeps its own
// wording, so payee matching never stops an import.
export async function matchPayees(
  model: Model,
  merchants: string[],
  payeeNames: string[],
  paymentProcessors: string[] = [],
) {
  const names = new Map(merchants.map((merchant) => [merchant, merchant]));
  const unique = [...names.keys()];
  const deadline = Date.now() + totalTimeoutMs;
  for (let start = 0; start < unique.length; start += merchantsPerCall) {
    const chunk = unique.slice(start, start + merchantsPerCall);
    const timeoutMs = Math.min(callTimeoutMs, deadline - Date.now());
    if (timeoutMs <= 0) break;
    try {
      const { payees } = await askModel(model, {
        name: "payees",
        instructions: instructions(payeeNames),
        input: JSON.stringify(chunk.map((merchant) => cleanMerchant(merchant, paymentProcessors))),
        jsonSchema: answerJsonSchema,
        answer,
        timeoutMs,
      });
      if (payees.length !== chunk.length) {
        throw new Error(`model named ${payees.length} payees for ${chunk.length} merchants`);
      }
      chunk.forEach((merchant, index) => {
        const payee = payees[index]!.trim();
        if (payee.length >= 1 && payee.length <= payeeNameLimit) names.set(merchant, payee);
      });
    } catch (error) {
      console.warn("Payee matching kept the bank's wording: " + String(error));
    }
  }
  return names;
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
