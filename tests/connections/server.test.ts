// Black-box tests for the connections server: a real process, a stand-in sync container on its
// unix socket, and requests made the way Tailscale Serve and the page make them.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import {
  repoRoot,
  shortTempDir,
  startService,
} from "../helpers/services.ts";

const origin = "https://import.example.ts.net";
const owner = "owner@example.com";
const ownerHeaders = {
  "tailscale-user-login": owner,
  host: "import.example.ts.net",
};

async function freePort() {
  const server = createNetServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  if (!address || typeof address === "string") throw new Error("No port");
  return address.port;
}

function get(port: number, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: Record<string, unknown> }>(
    (resolve, reject) => {
      const outgoing = request(
        { host: "127.0.0.1", port, path: "/", headers },
        (response) => {
          response.resume();
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
            }),
          );
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    },
  );
}

test("connections server", async (t) => {
  // The server reads the built page at startup; use a stand-in when it hasn't been built.
  const page = join(repoRoot, "src/connections/web/index.html");
  if (!existsSync(page)) {
    writeFileSync(page, "<html><script>void 0</script></html>");
    t.after(() => rmSync(page));
  }
  const dir = shortTempDir(t);
  const runDir = join(dir, "run");
  mkdirSync(join(runDir, "mail-status"), { recursive: true });

  // A stand-in for the Questrade sync container: sends its status and records commands.
  const commands: unknown[] = [];
  const syncSocket = join(runDir, "questrade", "service.sock");
  mkdirSync(dirname(syncSocket), { recursive: true });
  const sync = createServer();
  const syncViewers = new WebSocketServer({ noServer: true });
  // The live view's frame socket, like the sync server's /screen.
  const screenViewers = new WebSocketServer({ noServer: true });
  sync.on("upgrade", (req, net, head) => {
    const target = req.url === "/status" ? syncViewers : req.url === "/screen" ? screenViewers : undefined;
    if (!target) return net.destroy();
    target.handleUpgrade(req, net, head, (ws) => target.emit("connection", ws));
  });
  const questradeStatus = {
    bank: "questrade",
    attempt: "a1",
    revision: 3,
    phase: "done",
    message: "Import complete",
    connected: true,
    attention: false,
  };
  syncViewers.on("connection", (ws) => {
    ws.send(JSON.stringify(questradeStatus));
    ws.on("message", (raw) => commands.push(JSON.parse(raw.toString())));
  });
  sync.listen(syncSocket);
  await once(sync, "listening");
  t.after(() => {
    for (const ws of [...syncViewers.clients, ...screenViewers.clients]) ws.terminate();
    sync.close();
  });

  const port = await freePort();
  const service = startService(t, "src/connections/server.ts", {
    BANK_IMPORT_RUN_DIR: runDir,
    STATE_DIR: join(dir, "state"),
    PUBLIC_ORIGIN: origin,
    TAILSCALE_OWNER: owner,
    CONNECTIONS_PORT: String(port),
  });
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await get(port, {});
      break;
    } catch (error) {
      if (Date.now() > deadline || service.child.exitCode !== null) {
        throw new Error("Server did not start:\n" + service.output(), {
          cause: error,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  await t.test("the owner gets the page with its security headers", async () => {
    const reply = await get(port, ownerHeaders);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
    assert.match(
      String(reply.headers["content-security-policy"]),
      /script-src 'sha256-[^']+'/,
    );
  });

  await t.test("anyone else gets 403", async () => {
    for (const headers of [
      {},
      { ...ownerHeaders, "tailscale-user-login": "someone@example.com" },
      { ...ownerHeaders, host: "other.example.ts.net" },
    ]) {
      assert.equal((await get(port, headers)).status, 403);
    }
  });

  // Opens /live the way the browser does behind Tailscale Serve.
  const openPage = () =>
    new WebSocket(`ws://127.0.0.1:${port}/live`, {
      headers: { ...ownerHeaders, origin },
    });

  await t.test("the page gets each connection's status, and a checked command reaches that connection", async () => {
    const ws = openPage();
    t.after(() => ws.terminate());
    const [first] = (await once(ws, "message")) as [Buffer];
    let view = JSON.parse(first.toString()) as Record<string, { phase: string }>;
    while (!view.questrade) {
      const [next] = (await once(ws, "message")) as [Buffer];
      view = JSON.parse(next.toString());
    }
    assert.equal(view.questrade.phase, "done");
    const command = { type: "start", attempt: "a1", revision: 3 };
    ws.send(JSON.stringify({ bank: "questrade", command }));
    const until = Date.now() + 5_000;
    while (!commands.length && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(commands, [command]);
  });

  await t.test("a malformed command closes the page's connection", async () => {
    const ws = openPage();
    await once(ws, "message");
    ws.send(JSON.stringify({ bank: "questrade", command: { type: "explode" } }));
    const [code] = (await once(ws, "close")) as [number];
    assert.equal(code, 1008);
    assert.equal(commands.length, 1);
  });

  await t.test("a malformed status from a sync container is ignored", async () => {
    for (const ws of syncViewers.clients) {
      ws.send("not json");
      ws.send(JSON.stringify({ ...questradeStatus, revision: 4, message: "Still here" }));
    }
    const ws = openPage();
    t.after(() => ws.terminate());
    const until = Date.now() + 5_000;
    let message = "";
    while (message !== "Still here" && Date.now() < until) {
      const [next] = (await once(ws, "message")) as [Buffer];
      message = (JSON.parse(next.toString()) as Record<string, { message: string }>).questrade?.message ?? "";
    }
    assert.equal(message, "Still here");
    assert.equal(service.child.exitCode, null);
    assert.match(service.output(), /Ignored an unreadable status from the questrade connection/);
  });

  await t.test("live view frames reach only the pages watching that bank, tagged with the bank", async () => {
    const watcher = openPage();
    const other = openPage();
    t.after(() => (watcher.terminate(), other.terminate()));
    await Promise.all([once(watcher, "message"), once(other, "message")]);
    const otherFrames: Buffer[] = [];
    other.on("message", (data: Buffer, isBinary: boolean) => isBinary && otherFrames.push(data));
    const frames: Buffer[] = [];
    watcher.on("message", (data: Buffer, isBinary: boolean) => isBinary && frames.push(data));
    watcher.send(JSON.stringify({ watch: "questrade" }));
    const [link] = (await once(screenViewers, "connection")) as [WebSocket];
    // A page that just started watching waits for a key frame.
    link.send(Buffer.of(0, 7, 7));
    link.send(Buffer.of(1, 9, 9));
    const until = Date.now() + 5_000;
    while (!frames.length && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(frames.map((f) => [...f]), [[4, 1, 9, 9]]);
    assert.equal(otherFrames.length, 0);
    // Watching nothing closes the link to the sync.
    watcher.send(JSON.stringify({ watch: null }));
    await once(link, "close");
  });

  await t.test("a watch message for an unknown bank closes the page's connection", async () => {
    const ws = openPage();
    await once(ws, "message");
    ws.send(JSON.stringify({ watch: "piggy-bank" }));
    const [code] = (await once(ws, "close")) as [number];
    assert.equal(code, 1008);
  });
});
