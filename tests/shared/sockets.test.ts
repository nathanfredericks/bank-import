// Tests for posting JSON to another service over a unix socket.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { listenOnSocket, postLocal } from "../../src/shared/sockets.ts";

async function serve(
  t: TestContext,
  status: number,
  headers: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ipc-"));
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(req.method + " " + req.url + " " + body);
    res.writeHead(status, headers).end();
  });
  const path = join(dir, "service.sock");
  await listenOnSocket(server, path);
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, bodies };
}

test("postLocal sends the JSON body and reports a write on 204", async (t) => {
  const { path, bodies } = await serve(t, 204);
  assert.equal(await postLocal(path, "/snapshot", { a: 1 }), "write");
  assert.deepEqual(bodies, ['POST /snapshot {"a":1}']);
});

test("postLocal reports a preview when the service says so", async (t) => {
  const { path } = await serve(t, 204, { "x-import-mode": "preview" });
  assert.equal(await postLocal(path, "/snapshot", {}), "preview");
});

test("postLocal rejects any response other than 204", async (t) => {
  const { path } = await serve(t, 422);
  await assert.rejects(postLocal(path, "/snapshot", {}), /not confirmed/);
});
