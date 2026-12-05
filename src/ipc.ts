import { once } from "node:events";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { request, type Server } from "node:http";
import { dirname } from "node:path";
import { z } from "zod";
import { bankIds, problems, type Command, type Status } from "./flow.ts";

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

// Tests point this at a temporary folder.
const SOCKET_ROOT = process.env.BANK_IMPORT_RUN_DIR ?? "/run/bank-import";
export const PURCHASE_STATUS_DIR = SOCKET_ROOT + "/mail-status";
export const PURCHASE_STATUS_FILE = "purchase-status.json";

export function socket(role: string) {
  return `${SOCKET_ROOT}/${role}/service.sock`;
}

export async function listenOnSocket(server: Server, path: string) {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o600);
}

export function postLocal(path: string, route: string, data: unknown) {
  return new Promise<"write" | "preview">((resolve, reject) => {
    const clientRequest = request(
      {
        socketPath: path,
        path: route,
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(120_000),
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          if (response.statusCode !== 204) {
            reject(new Error("Local operation was not confirmed."));
          } else if (response.headers["x-import-mode"] === "preview") {
            resolve("preview");
          } else {
            resolve("write");
          }
        });
        response.on("error", reject);
      },
    );
    clientRequest.on("error", reject);
    clientRequest.end(JSON.stringify(data));
  });
}
