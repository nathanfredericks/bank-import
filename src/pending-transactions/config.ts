// Reads the pending-transactions settings: PURCHASE_CONFIG, MAIL_HANDOFF_AT, PAYMENT_PROCESSORS and the model.
import { z } from "zod";
import { modelFromEnv, type Model } from "../shared/ai.ts";
import { required } from "../shared/env.ts";

const configSchema = z.object({
  bucket: z.string().min(1),
  email: z.array(
    z.object({
      bank: z.enum(["bmo", "rogers-bank"]),
      ynabAccountId: z.string().min(1),
      emailAddress: z.email(),
      emailSubject: z.string().min(1),
      last4: z.array(z.string().regex(/^\d{4}$/)),
    }),
  ),
  banks: z.object({
    "eq-bank": z.object({ alertAccountId: z.string().min(1) }),
  }),
});

export type Config = z.infer<typeof configSchema> & {
  // Mail sent or delivered before this moment belongs to the previous importer.
  handoffAt: Date;
  // Names like "Square" that the model must keep out of the merchant.
  paymentProcessors: string[];
};

export function loadConfig(): { config: Config; model: Model } {
  // The JSON parse error would quote the setting, so only its name is reported.
  const text = required("PURCHASE_CONFIG");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("PURCHASE_CONFIG is not valid JSON");
  }
  // Zod's issues name the field (like email.0.bank) without quoting its value.
  const result = configSchema.safeParse(json);
  if (!result.success) {
    throw new Error("PURCHASE_CONFIG is invalid:\n" + z.prettifyError(result.error));
  }
  const source = result.data;

  const handoffAt = new Date(required("MAIL_HANDOFF_AT"));
  if (Number.isNaN(handoffAt.getTime()))
    throw new Error("MAIL_HANDOFF_AT is not a date");

  const paymentProcessors = (process.env.PAYMENT_PROCESSORS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

  const model = modelFromEnv(process.env);
  if (!model) throw new Error("OPENAI_API_KEY and OPENAI_MODEL are required");

  return { config: { ...source, handoffAt, paymentProcessors }, model };
}
