// Zod schemas for connection statuses and update mode commands.
// Temporary home: both the sync server and the update mode server still parse these.
import { z } from "zod";
import { bankIds } from "./banks.ts";
import { problems, type Command, type Status } from "./connection-status.ts";

export const bankSchema = z.enum(bankIds);

export const commandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal(["start", "cancel"]),
    attempt: z.string().max(64),
    revision: z.int().nonnegative(),
  }),
  z.object({
    type: z.literal("submit"),
    attempt: z.string().max(64),
    revision: z.int().nonnegative(),
    value: z.string().max(128),
  }),
]) satisfies z.ZodType<Command>;

const statusFields = {
  bank: bankSchema,
  attempt: z.string(),
  revision: z.int().nonnegative(),
  source: z.enum(["owner", "schedule"]).optional(),
  message: z.string(),
  connected: z.boolean(),
  attention: z.boolean(),
  preview: z.boolean().optional(),
  problem: z.enum(problems).optional(),
  retryAt: z.number().optional(),
};

export const statusSchema = z.discriminatedUnion("phase", [
  z.object({
    ...statusFields,
    phase: z.literal("choose"),
    options: z.array(z.string()),
  }),
  z.object({ ...statusFields, phase: z.literal("code"), method: z.string() }),
  z.object({
    ...statusFields,
    phase: z.enum([
      "idle",
      "working",
      "fetching",
      "done",
      "expired",
      "failed",
      "canceled",
    ]),
  }),
]) satisfies z.ZodType<Status>;
