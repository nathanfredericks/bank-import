// Entry point for update mode: serves the private page and relays WebSocket messages to each connection.
import { createHash } from "node:crypto";
import { readFileSync, watch } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { authorized, pageHeaders, upgradeAllowed } from "./access.ts";
import { connectionAlerts } from "./alerts.ts";
import { required } from "../shared/env.ts";
import { bankIds, type BankId } from "../shared/banks.ts";
import type { Status } from "../shared/connection-status.ts";
import {
  bankSchema,
  commandSchema,
  statusSchema,
} from "../shared/connection-status-schemas.ts";
import {
  PURCHASE_STATUS_DIR,
  PURCHASE_STATUS_FILE,
  socket,
} from "../shared/sockets.ts";
import { readJson } from "../shared/state.ts";

const origin = new URL(required("PUBLIC_ORIGIN")).origin;
const owner = required("TAILSCALE_OWNER").toLowerCase();
const liveHtml = readFileSync(new URL("./web/index.html", import.meta.url));
const script = liveHtml.toString().match(/<script>([\s\S]*)<\/script>/)?.[1];
if (!script) throw new Error("Missing UI bundle");
const scriptHash = createHash("sha256").update(script).digest("base64");

const purchaseStatusSchema = z.object({
  issues: z
    .array(
      z.object({
        bank: z.enum(["bmo", "rogers-bank", "eq-bank", "unknown"]),
      }),
    )
    .max(8),
});
const noticePath = join(required("STATE_DIR"), "connection-notices.json");
const notifyOwner = connectionAlerts(noticePath, origin);

const readers = new Map<BankId, WebSocket>();
const states: Partial<Record<BankId, Status>> = {};
const viewers = new WebSocketServer({ noServer: true, maxPayload: 2048 });
let purchase = readPurchaseStatus();
let stopping = false;

function readPurchaseStatus() {
  return readJson(
    join(PURCHASE_STATUS_DIR, PURCHASE_STATUS_FILE),
    purchaseStatusSchema,
  );
}

function view() {
  return JSON.stringify({ ...states, purchase });
}

function broadcast() {
  const data = view();
  for (const viewer of viewers.clients) {
    if (viewer.readyState === WebSocket.OPEN) viewer.send(data);
  }
}

function connect(bank: BankId) {
  if (stopping) return;
  const ws = new WebSocket("ws+unix://" + socket(bank) + ":/status", {
    maxPayload: 8192,
  });
  readers.set(bank, ws);
  ws.on("message", (raw) => {
    let state: Status;
    try {
      state = statusSchema.parse(JSON.parse(raw.toString()));
      if (state.bank !== bank) throw new Error("status is for " + state.bank);
    } catch (error) {
      console.error("Rejected " + bank + " status: " + String(error));
      ws.terminate();
      return;
    }
    states[bank] = state;
    broadcast();
    notifyOwner(state).catch(() =>
      console.error("Connection notification could not be confirmed."),
    );
  });
  ws.on("error", () => ws.terminate());
  ws.on("close", () => {
    delete states[bank];
    broadcast();
    if (!stopping) setTimeout(() => connect(bank), 1500).unref();
  });
}

const purchaseWatch = watch(PURCHASE_STATUS_DIR, (_event, file) => {
  if (file !== PURCHASE_STATUS_FILE) return;
  try {
    purchase = readPurchaseStatus();
    broadcast();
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
  res.writeHead(200, pageHeaders(origin, scriptHash)).end(liveHtml);
});
server.on("upgrade", (req, net, head) => {
  if (!upgradeAllowed(req, owner, origin)) {
    net.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  viewers.handleUpgrade(req, net, head, (ws) => viewers.emit("connection", ws));
});

const viewerMessage = z.object({ bank: bankSchema, command: commandSchema });
viewers.on("connection", (ws) => {
  ws.on("error", () => ws.terminate());
  ws.send(view());
  ws.on("message", (raw) => {
    try {
      const { bank, command } = viewerMessage.parse(JSON.parse(raw.toString()));
      const reader = readers.get(bank);
      if (reader?.readyState === WebSocket.OPEN) {
        reader.send(JSON.stringify(command));
      } else {
        ws.send(view());
      }
    } catch {
      ws.close(1008);
    }
  });
});

for (const bank of bankIds) connect(bank);
server.listen(41874, "127.0.0.1");

function stop() {
  stopping = true;
  purchaseWatch.close();
  for (const ws of [...readers.values(), ...viewers.clients]) ws.terminate();
  server.close();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
