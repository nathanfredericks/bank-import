// Entry point for YNAB import: one socket per bank for sync results, plus one for pending transactions.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { z } from "zod";
import { bankIds, type BankId } from "../shared/banks.ts";
import { serialQueue } from "../shared/queue.ts";
import { listenOnSocket, socket } from "../shared/sockets.ts";
import {
  pendingTransactionSchema,
  syncResultSchema,
  type ImportReply,
  type PendingReply,
} from "../shared/sync-result.ts";
import { loadConfig } from "./config.ts";
import { createPendingTransaction, importSyncResult, previewImport } from "./import.ts";

const config = loadConfig(process.env);
if (!config.model) {
  console.warn("Payee matching is off: AI_API_KEY is not set for the YNAB writer.");
}

// POST /snapshot: the body is the bank's sync result.
async function importFrom(bank: BankId, body: unknown): Promise<ImportReply> {
  const result = syncResultSchema.parse(body);
  if (!config.writeEnabled) {
    await previewImport(config, bank, result);
    return { preview: true };
  }
  await importSyncResult(config, bank, result);
  return { preview: false };
}

// POST /pending: the body is a pending transaction from a purchase alert.
async function createPending(body: unknown): Promise<PendingReply> {
  if (!config.writeEnabled) throw new Error("YNAB writes are disabled");
  const pending = pendingTransactionSchema.parse(body);
  return createPendingTransaction(config, pending);
}

type Handler = (body: unknown) => Promise<unknown>;

function serve(name: string, route: string, handle: Handler) {
  // A retry that overlaps a slow request must wait, or both would post the same adjustment.
  const enqueue = serialQueue();
  return createServer((req, res) => {
    enqueue(() => reply(name, route, handle, req, res));
  });
}

async function reply(
  name: string,
  route: string,
  handle: Handler,
  req: IncomingMessage,
  res: ServerResponse,
) {
  if (req.method !== "POST" || req.url !== route) {
    res.writeHead(404).end();
    return;
  }
  try {
    const answer = await handle(await json(req));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  } catch (error) {
    const reason = error instanceof z.ZodError ? "invalid data" : String(error);
    console.error("YNAB operation failed for " + name + ": " + reason);
    res.writeHead(422).end();
  }
}

for (const bank of bankIds) {
  const server = serve(bank, "/snapshot", (body) => importFrom(bank, body));
  await listenOnSocket(server, socket("writer-" + bank));
}
await listenOnSocket(serve("purchase", "/pending", createPending), socket("writer-purchase"));
