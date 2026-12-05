// Tests for posting JSON to another service over a unix socket.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { listenOnSocket, postJson } from "../../src/shared/sockets.ts";

async function serve(t: TestContext, status: number, reply = "", delayMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), "ipc-"));
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(req.method + " " + req.url + " " + body);
    setTimeout(() => res.writeHead(status).end(reply), delayMs);
  });
  const path = join(dir, "service.sock");
  await listenOnSocket(server, path);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, bodies };
}

test("postJson sends the JSON body and returns the JSON reply", async (t) => {
  const { path, bodies } = await serve(t, 200, '{"preview":true}');
  assert.deepEqual(await postJson(path, "/snapshot", { a: 1 }), {
    preview: true,
  });
  assert.deepEqual(bodies, ['POST /snapshot {"a":1}']);
});

test("postJson returns undefined for a 204 reply", async (t) => {
  const { path } = await serve(t, 204);
  assert.equal(await postJson(path, "/schedule", null), undefined);
});

test("postJson rejects any other status", async (t) => {
  const { path } = await serve(t, 422);
  await assert.rejects(postJson(path, "/snapshot", {}), /HTTP 422/);
});

test("postJson stops waiting when the caller aborts", async (t) => {
  const { path } = await serve(t, 200, "{}", 500);
  const controller = new AbortController();
  const reply = postJson(path, "/snapshot", {}, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error("stopped")), 50);
  await assert.rejects(reply);
});
