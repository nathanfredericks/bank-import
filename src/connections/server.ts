// Entry point for the connections page: serves the private page and relays WebSocket messages to each connection.
import { createHash } from "node:crypto";
import { readFileSync, watch } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import { authorized, pageHeaders, upgradeAllowed } from "./access.ts";
import { ConnectionAlerts } from "./alerts.ts";
import { required } from "../shared/env.ts";
import { bankIds, type BankId } from "../shared/banks.ts";
import type { Command, Status } from "../shared/connection-status.ts";
import {
  PENDING_STATUS_DIR,
  PENDING_STATUS_FILE,
  socket,
} from "../shared/sockets.ts";
import { readJson } from "../shared/state.ts";

const origin = new URL(required("PUBLIC_ORIGIN")).origin;
const owner = required("TAILSCALE_OWNER").toLowerCase();
const page = readFileSync(new URL("./web/index.html", import.meta.url));
const script = page.toString().match(/<script>([\s\S]*)<\/script>/)?.[1];
if (!script) throw new Error("Missing UI bundle");
const scriptHash = createHash("sha256").update(script).digest("base64");

// What the page sends: a command for one connection. Checked here, once, before it reaches a sync.
const pageMessageSchema = z.object({
  bank: z.enum(bankIds),
  command: z.discriminatedUnion("type", [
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
  ]) satisfies z.ZodType<Command>,
});

// The pending transactions service's status file: purchase emails it couldn't read.
const pendingStatusSchema = z.object({
  issues: z
    .array(
      z.object({
        bank: z.enum(["bmo", "rogers-bank", "eq-bank", "unknown"]),
      }),
    )
    .max(8),
});

const alerts = new ConnectionAlerts(
  join(required("STATE_DIR"), "connection-notices.json"),
  origin,
);
const connections = new Map<BankId, WebSocket>();
const statuses: Partial<Record<BankId, Status>> = {};
const viewers = new WebSocketServer({ noServer: true, maxPayload: 2048 });
let pendingStatus = readPendingStatus();
let stopping = false;

function readPendingStatus() {
  return readJson(
    join(PENDING_STATUS_DIR, PENDING_STATUS_FILE),
    pendingStatusSchema,
  );
}

// Everything the page shows: each connection's status plus the purchase email issues.
function pageData() {
  return JSON.stringify({ ...statuses, purchase: pendingStatus });
}

function sendToViewers() {
  const data = pageData();
  for (const viewer of viewers.clients) {
    if (viewer.readyState === WebSocket.OPEN) viewer.send(data);
  }
}

// Follows one bank's sync container, reconnecting when it restarts.
function connect(bank: BankId) {
  if (stopping) return;
  const ws = new WebSocket("ws+unix://" + socket(bank) + ":/status", {
    maxPayload: 8192,
  });
  connections.set(bank, ws);
  ws.on("message", (raw) => statusReceived(bank, raw));
  ws.on("error", () => ws.terminate());
  ws.on("close", () => {
    delete statuses[bank];
    sendToViewers();
    if (!stopping) setTimeout(() => connect(bank), 1500).unref();
  });
}

function statusReceived(bank: BankId, raw: RawData) {
  let status: Status;
  try {
    status = JSON.parse(raw.toString()) as Status;
  } catch {
    console.error("Ignored an unreadable status from the " + bank + " connection.");
    return;
  }
  statuses[bank] = status;
  sendToViewers();
  alerts.statusChanged(status).catch(reportAlertFailure);
}

function reportAlertFailure() {
  console.error("Connection notification could not be confirmed.");
}

// Passes a checked command to its connection, or resends the page data if that connection is down.
function commandReceived(ws: WebSocket, raw: RawData) {
  let message: z.infer<typeof pageMessageSchema>;
  try {
    message = pageMessageSchema.parse(JSON.parse(raw.toString()));
  } catch {
    ws.close(1008);
    return;
  }
  const connection = connections.get(message.bank);
  if (connection?.readyState === WebSocket.OPEN) {
    connection.send(JSON.stringify(message.command));
  } else {
    ws.send(pageData());
  }
}

const pendingStatusWatch = watch(PENDING_STATUS_DIR, (_event, file) => {
  if (file !== PENDING_STATUS_FILE) return;
  try {
    pendingStatus = readPendingStatus();
    sendToViewers();
  } catch {
    console.error("Could not read purchase mail status.");
  }
});

const server = createServer((req, res) => {
  if (!authorized(req.headers, owner, origin)) {
    res
      .writeHead(403, { "content-type": "text/plain" })
      .end("Open Bank Import from your authorized device.");
    return;
  }
  if (req.url !== "/" || req.method !== "GET") {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, pageHeaders(origin, scriptHash)).end(page);
});
server.on("upgrade", (req, net, head) => {
  if (!upgradeAllowed(req, owner, origin)) {
    net.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  viewers.handleUpgrade(req, net, head, (ws) => viewers.emit("connection", ws));
});

viewers.on("connection", (ws) => {
  ws.on("error", () => ws.terminate());
  ws.send(pageData());
  ws.on("message", (raw) => commandReceived(ws, raw));
});

for (const bank of bankIds) connect(bank);
// A notice held back by the once-a-day limit goes out when it is due, even if no status changes.
const hourly = setInterval(
  () => alerts.sendPending().catch(reportAlertFailure),
  3_600_000,
);
// Tests set CONNECTIONS_PORT to a free port.
server.listen(Number(process.env.CONNECTIONS_PORT ?? 41874), "127.0.0.1");

function stop() {
  stopping = true;
  clearInterval(hourly);
  pendingStatusWatch.close();
  for (const ws of [...connections.values(), ...viewers.clients]) {
    ws.terminate();
  }
  server.close();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
