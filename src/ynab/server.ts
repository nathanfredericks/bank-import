// Entry point for YNAB import: one socket per bank for sync results, plus one for pending transactions.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { json } from "node:stream/consumers";
import { z } from "zod";
import { bankIds, type BankId } from "../shared/banks.ts";
import { listenOnSocket, socket } from "../shared/sockets.ts";
import { serialQueue } from "../shared/queue.ts";
import {
  loadConfig,
  previewSnapshot,
  writePending,
  writeSnapshot,
} from "./import.ts";

const config = loadConfig(process.env);
const snapshotRequest = z.object({ snapshot: z.unknown() });

function serve(source: BankId | "purchase") {
  // A retry that overlaps a slow request must wait, or both would post the same adjustment.
  const enqueue = serialQueue();
  return createServer((req, res) => {
    enqueue(() => handle(source, req, res));
  });
}

async function handle(
  source: BankId | "purchase",
  req: IncomingMessage,
  res: ServerResponse,
) {
  const path = source === "purchase" ? "/pending" : "/snapshot";
  if (req.method !== "POST" || req.url !== path) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = await json(req);
    if (source === "purchase") {
      if (!config.writeEnabled) throw new Error("YNAB writes are disabled");
      await writePending(config, body);
    } else if (config.writeEnabled) {
      await writeSnapshot(config, source, snapshotRequest.parse(body).snapshot);
    } else {
      const { snapshot } = snapshotRequest.parse(body);
      const result = await previewSnapshot(config, source, snapshot);
      console.info(
        JSON.stringify({ bank: source, mode: "preview", ...result }),
      );
      res.setHeader("x-import-mode", "preview");
    }
    res.writeHead(204).end();
  } catch (err) {
    const reason = err instanceof z.ZodError ? "invalid data" : String(err);
    console.error("YNAB operation failed for " + source + ": " + reason);
    res.writeHead(422).end();
  }
}

for (const source of [...bankIds, "purchase"] as const) {
  await listenOnSocket(serve(source), socket("writer-" + source));
}
