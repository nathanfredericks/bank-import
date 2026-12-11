// Entry point for one bank's sync container: runs syncs, serves status over WebSocket, hands results to YNAB import.
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import {
  Attempt,
  CHECK_YNAB,
  IMPORT_TIMEOUT_MS,
  type SyncFlow,
} from "./attempt.ts";
import { loadBank } from "../banks/all-banks.ts";
import { screenHub } from "../banks/screen-feed.ts";
import { ConnectionError } from "../banks/connection-errors.ts";
import { bankIds, isBankId } from "../shared/banks.ts";
import {
  problems,
  type Command,
  type Status,
} from "../shared/connection-status.ts";
import { required } from "../shared/env.ts";
import { listenOnSocket, postJson, socket } from "../shared/sockets.ts";
import { readJson, writeJson } from "../shared/state.ts";
import type { ImportReply } from "../shared/sync-result.ts";

const bank = required("BANK_ID");
if (!isBankId(bank)) throw new Error("Unknown BANK_ID " + bank);
const expectedAccountIds = z
  .array(z.uuid())
  .nonempty()
  .parse(JSON.parse(required("EXPECTED_ACCOUNTS")));
if (new Set(expectedAccountIds).size !== expectedAccountIds.length) {
  throw new Error("Duplicate expected account");
}
// Load the bank now so a missing bank setting stops this container at startup, naming it.
const BankClass = await loadBank(bank);
const statusFile = join(required("STATE_DIR"), "status.json");
const viewers = new WebSocketServer({ noServer: true, maxPayload: 2048 });
// The live view's frames go out on their own socket; nothing comes in on it.
const screenViewers = new WebSocketServer({ noServer: true, maxPayload: 1024 });
// A viewer that falls this far behind skips frames until the next key frame.
const SCREEN_BACKLOG = 1024 * 1024;

// status.json as written by publish(); checked when read back after a restart.
const sharedFields = {
  bank: z.enum(bankIds),
  attempt: z.string(),
  revision: z.int().nonnegative(),
  source: z.enum(["owner", "schedule"]).optional(),
  message: z.string(),
  connected: z.boolean(),
  attention: z.boolean(),
  preview: z.boolean().optional(),
  problem: z.enum(problems).optional(),
  retryAt: z.number().optional(),
  codeStreak: z.int().nonnegative().optional(),
  manualStart: z.boolean().optional(),
  failStreak: z.int().nonnegative().optional(),
  lastSyncedAt: z.number().optional(),
};
const statusSchema = z.discriminatedUnion("phase", [
  z.object({
    ...sharedFields,
    phase: z.literal("choose"),
    options: z.array(z.string()),
  }),
  z.object({
    ...sharedFields,
    phase: z.literal("code"),
    method: z.string(),
    digits: z.int().positive().optional(),
  }),
  z.object({
    ...sharedFields,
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

// One sync: read the bank, then hand the result to YNAB import and report whether it was a preview.
async function sync(flow: SyncFlow) {
  const result = await new BankClass(flow, expectedAccountIds).sync();
  flow.importing();
  try {
    return await postJson<ImportReply>(
      socket("writer-" + bank),
      "/snapshot",
      result,
      { signal: flow.signal, timeoutMs: IMPORT_TIMEOUT_MS },
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "writer_handoff_failed",
        bank,
        error: error instanceof Error ? error.message : typeof error,
      }),
    );
    throw new ConnectionError("incomplete", CHECK_YNAB);
  }
}

function readSavedStatus() {
  try {
    return readJson(statusFile, statusSchema);
  } catch (error) {
    console.error("Ignoring unreadable " + statusFile + ": " + String(error));
  }
}

// Saves each status and sends it to every open connections page.
function publish(status: Status) {
  writeJson(statusFile, status);
  const data = JSON.stringify(status);
  for (const viewer of viewers.clients) {
    if (viewer.readyState === WebSocket.OPEN) viewer.send(data);
  }
}

const attempt = new Attempt({
  bank,
  run: sync,
  publish,
  saved: readSavedStatus(),
});

// The connections server has already checked each command; only it can reach this socket.
function receiveCommand(ws: WebSocket, raw: RawData) {
  try {
    attempt.command(JSON.parse(raw.toString()) as Command);
    ws.send(JSON.stringify(attempt.state));
  } catch {
    ws.close(1011);
  }
}

screenViewers.on("connection", (ws) => {
  let skipping = false;
  const stop = screenHub.watch((frame, key) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (key) skipping = false;
    if (skipping || ws.bufferedAmount > SCREEN_BACKLOG) {
      skipping = true;
      return;
    }
    ws.send(Buffer.concat([Buffer.of(key ? 1 : 0), frame]));
  });
  ws.on("error", () => ws.terminate());
  ws.on("close", stop);
});

viewers.on("connection", (ws) => {
  ws.send(JSON.stringify(attempt.state));
  ws.on("error", () => ws.terminate());
  ws.on("message", (raw) => receiveCommand(ws, raw));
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
  const target =
    req.url === "/status" ? viewers : req.url === "/screen" ? screenViewers : undefined;
  if (!target) {
    net.destroy();
    return;
  }
  target.handleUpgrade(req, net, head, (ws) => target.emit("connection", ws));
});
await listenOnSocket(server, socket(bank));

async function stop() {
  server.close();
  for (const viewer of [...viewers.clients, ...screenViewers.clients]) viewer.terminate();
  await attempt.close();
  process.exit(0);
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
