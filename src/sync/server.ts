// Entry point for one bank's sync container: runs syncs, serves status over WebSocket, hands results to YNAB import.
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { Attempt, type ReaderFlow } from "./attempt.ts";
import { loadBank } from "../banks/all-banks.ts";
import { closeBrowser } from "../banks/browser.ts";
import { required } from "../shared/env.ts";
import { ConnectionError } from "../banks/connection-errors.ts";
import {
  bankSchema,
  commandSchema,
  statusSchema,
} from "../shared/connection-status-schemas.ts";
import { listenOnSocket, postLocal, socket } from "../shared/sockets.ts";
import { readJson, writeJson } from "../shared/state.ts";

const bank = bankSchema.parse(required("BANK_ID"));
const expectedAccountIds = z
  .array(z.uuid())
  .nonempty()
  .parse(JSON.parse(required("EXPECTED_ACCOUNTS")));
if (new Set(expectedAccountIds).size !== expectedAccountIds.length) {
  throw new Error("Duplicate expected account");
}
// Load the bank now so a missing bank setting stops this container at startup, naming it.
const BankClass = await loadBank(bank);
const stateFile = join(required("STATE_DIR"), "status.json");
const viewers = new WebSocketServer({ noServer: true, maxPayload: 2048 });

async function run(flow: ReaderFlow) {
  const snapshot = await new BankClass(flow, expectedAccountIds).sync();
  flow.signal.throwIfAborted();
  flow.progress("Checking the import with YNAB");
  return postLocal(socket("writer-" + bank), "/snapshot", {
    bank,
    snapshot,
  }).catch((error: unknown) => {
    console.error(
      JSON.stringify({
        event: "writer_handoff_failed",
        bank,
        error: error instanceof Error ? error.message : typeof error,
      }),
    );
    throw new ConnectionError(
      "incomplete",
      "The bank connection worked. Check YNAB before trying this import again.",
    );
  });
}

function readSavedStatus() {
  try {
    return readJson(stateFile, statusSchema);
  } catch (error) {
    console.error("Ignoring unreadable " + stateFile + ": " + String(error));
  }
}

const attempt = new Attempt({
  bank,
  run: async (flow) => {
    let closing: Promise<void> | undefined;
    const closeOnAbort = () => {
      closing = closeBrowser()?.catch(() => {});
    };
    flow.signal.addEventListener("abort", closeOnAbort, { once: true });
    try {
      return await run(flow);
    } finally {
      flow.signal.removeEventListener("abort", closeOnAbort);
      await closing;
    }
  },
  publish: (state) => {
    writeJson(stateFile, state);
    for (const viewer of viewers.clients) {
      if (viewer.readyState === WebSocket.OPEN) {
        viewer.send(JSON.stringify(state));
      }
    }
  },
  saved: readSavedStatus(),
});

viewers.on("connection", (ws) => {
  ws.send(JSON.stringify(attempt.state));
  ws.on("error", () => ws.terminate());
  ws.on("message", (raw) => {
    try {
      const parsed = commandSchema.safeParse(JSON.parse(raw.toString()));
      if (!parsed.success) {
        ws.close(1008);
        return;
      }
      attempt.command(parsed.data);
      ws.send(JSON.stringify(attempt.state));
    } catch {
      ws.close(1011);
    }
  });
});

const server = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/schedule") {
    attempt.start("schedule");
    res.writeHead(204).end();
  } else {
    res.writeHead(404).end();
  }
});
server.on("upgrade", (req, net, head) => {
  if (req.url !== "/status") {
    net.destroy();
    return;
  }
  viewers.handleUpgrade(req, net, head, (ws) => viewers.emit("connection", ws));
});
await listenOnSocket(server, socket(bank));

async function stop() {
  server.close();
  for (const viewer of viewers.clients) viewer.terminate();
  await attempt.close();
  await closeBrowser();
  process.exit(0);
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
