// Entry point for the budget writer: one socket per bank for sync results, plus one for pending transactions.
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

async function selectWriter() {
  if (process.env.BUDGET_WRITER === "actual") {
    const { loadActualConfig } = await import("../actual/config.ts");
    const { openActual } = await import("../actual/client.ts");
    const { actualWriter } = await import("../actual/writer.ts");
    const config = loadActualConfig(process.env);
    return actualWriter(config, await openActual(config.client));
  }
  if (process.env.BUDGET_WRITER && process.env.BUDGET_WRITER !== "ynab") {
    throw new Error("BUDGET_WRITER must be ynab or actual");
  }

  const config = loadConfig(process.env);
  if (!config.model) {
    console.warn("Payee matching is off: AI_API_KEY is not set for the YNAB writer.");
  }
  return {
    writeEnabled: config.writeEnabled,
    async import(bank: BankId, result: ReturnType<typeof syncResultSchema.parse>) {
      if (config.writeEnabled) await importSyncResult(config, bank, result);
      else await previewImport(config, bank, result);
    },
    pending: (transaction: ReturnType<typeof pendingTransactionSchema.parse>) =>
      createPendingTransaction(config, transaction),
  };
}

const writer = await selectWriter();
const enqueue = serialQueue();

// POST /snapshot: the body is the bank's sync result.
async function importFrom(bank: BankId, body: unknown): Promise<ImportReply> {
  await writer.import(bank, syncResultSchema.parse(body));
  return { preview: !writer.writeEnabled };
}

// POST /pending: the body is a pending transaction from a purchase alert.
async function createPending(body: unknown): Promise<PendingReply> {
  if (!writer.writeEnabled) throw new Error("Budget writes are disabled");
  return writer.pending(pendingTransactionSchema.parse(body));
}

type Handler = (body: unknown) => Promise<unknown>;

function serve(name: string, route: string, handle: Handler) {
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
    console.error("Budget writer failed for " + name + ": " + reason);
    res.writeHead(422).end();
  }
}

for (const bank of bankIds) {
  const server = serve(bank, "/snapshot", (body) => importFrom(bank, body));
  await listenOnSocket(server, socket("writer-" + bank));
}
await listenOnSocket(serve("purchase", "/pending", createPending), socket("writer-purchase"));
