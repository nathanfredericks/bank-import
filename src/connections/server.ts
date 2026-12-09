// Entry point for the connections page: serves the private page and relays WebSocket messages to each connection.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import { authorized, pageHeaders, upgradeAllowed } from "./access.ts";
import { ConnectionAlerts } from "./alerts.ts";
import { required } from "../shared/env.ts";
import { bankIds, type BankId } from "../shared/banks.ts";
import type { Command, Status } from "../shared/connection-status.ts";
import { socket } from "../shared/sockets.ts";

const origin = new URL(required("PUBLIC_ORIGIN")).origin;
const owner = required("TAILSCALE_OWNER").toLowerCase();
const page = readFileSync(new URL("./web/index.html", import.meta.url));
const script = page.toString().match(/<script>([\s\S]*)<\/script>/)?.[1];
if (!script) throw new Error("Missing UI bundle");
const scriptHash = createHash("sha256").update(script).digest("base64");

// What the page sends: a command for one connection, checked here once before it reaches a sync,
// or which bank's live view it watches (null for none).
const commandSchema = z.object({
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
const pageMessageSchema = z.union([
  commandSchema,
  z.object({ watch: z.enum(bankIds).nullable() }).strict(),
]);

const alerts = new ConnectionAlerts(
  join(required("STATE_DIR"), "connection-notices.json"),
  origin,
);
const connections = new Map<BankId, WebSocket>();
const statuses: Partial<Record<BankId, Status>> = {};
const viewers = new WebSocketServer({ noServer: true, maxPayload: 2048 });
// The live view: which bank each page watches, and one link per watched bank's sync.
const watching = new Map<WebSocket, BankId>();
const screenLinks = new Map<BankId, WebSocket>();
// Pages that fell behind skip frames until the next key frame.
const skipping = new WeakSet<WebSocket>();
const SCREEN_BACKLOG = 1024 * 1024;
let stopping = false;

// Everything the page shows: each connection's status.
function pageData() {
  return JSON.stringify(statuses);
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

// Opens a screen link for each watched bank and closes the rest.
function updateScreenLinks() {
  const wanted = new Set(watching.values());
  for (const [bank, link] of screenLinks) {
    if (!wanted.has(bank)) {
      screenLinks.delete(bank);
      link.terminate();
    }
  }
  for (const bank of wanted) {
    if (!screenLinks.has(bank)) openScreenLink(bank);
  }
}

function openScreenLink(bank: BankId) {
  if (stopping) return;
  const link = new WebSocket("ws+unix://" + socket(bank) + ":/screen", {
    maxPayload: 4 * 1024 * 1024,
  });
  screenLinks.set(bank, link);
  const index = Buffer.of(bankIds.indexOf(bank));
  link.on("message", (data: Buffer, isBinary) => {
    if (!isBinary || data.length < 2) return;
    // The sync sends [key flag, frame]; pages get [bank index, key flag, frame].
    const key = data[0] === 1;
    const frame = Buffer.concat([index, data]);
    for (const [viewer, watched] of watching) {
      if (watched !== bank || viewer.readyState !== WebSocket.OPEN) continue;
      if (key) skipping.delete(viewer);
      if (skipping.has(viewer) || viewer.bufferedAmount > SCREEN_BACKLOG) {
        skipping.add(viewer);
        continue;
      }
      viewer.send(frame);
    }
  });
  link.on("error", () => link.terminate());
  link.on("close", () => {
    if (screenLinks.get(bank) !== link) return;
    screenLinks.delete(bank);
    // The sync container restarted; follow it while someone still watches.
    setTimeout(updateScreenLinks, 1500).unref();
  });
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
  if ("watch" in message) {
    if (message.watch) watching.set(ws, message.watch);
    else watching.delete(ws);
    skipping.add(ws);
    updateScreenLinks();
    return;
  }
  const connection = connections.get(message.bank);
  if (connection?.readyState === WebSocket.OPEN) {
    connection.send(JSON.stringify(message.command));
  } else {
    ws.send(pageData());
  }
}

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
  ws.on("close", () => {
    watching.delete(ws);
    updateScreenLinks();
  });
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
  for (const ws of [...connections.values(), ...screenLinks.values(), ...viewers.clients]) {
    ws.terminate();
  }
  server.close();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
