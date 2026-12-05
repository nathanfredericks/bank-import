// Black-box tests for a bank's sync service, using Questrade (API-only, so no browser):
// real process and sockets, a stand-in YNAB service socket, and a fake Questrade API over fetch.
// They check only what the update mode page and the YNAB service can see, so they hold across the refactor.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ServerResponse } from "node:http";
import { accountId } from "../../src/banks/Bank.ts";
import { readFixture } from "../helpers/banks.ts";
import { readFetchLog, scenarioEnv } from "../helpers/fake-fetch.ts";
import {
  fakeSocketServer,
  MessageFeed,
  shortTempDir,
  socketRequest,
  startService,
  waitForFiles,
} from "../helpers/services.ts";

type Status = {
  bank: string;
  attempt: string;
  revision: number;
  phase: string;
  connected: boolean;
  attention: boolean;
  preview?: boolean;
  problem?: string;
  retryAt?: number;
};

const tfsa = accountId("51234567");
const margin = accountId("51234568");
const apiServer = "https://api01.iq.questrade.com/";
const expectedSyncResult = JSON.parse(readFixture("banks/questrade/sync-result.json"));

// How the YNAB service answers /snapshot, and where the sync result sits in the request.
// These are the only places the tests know the YNAB service protocol.
type ImportMode = "write" | "preview" | "fail";
function importReply(mode: ImportMode, res: ServerResponse) {
  if (mode === "fail") res.writeHead(422).end();
  else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ preview: mode === "preview" }));
}
function syncResultIn(body: string): unknown {
  return JSON.parse(body);
}

const isFinished = (status: Status) =>
  ["done", "failed", "expired", "canceled"].includes(status.phase);

test("Questrade sync service", async (t) => {
  const dir = shortTempDir(t);
  const runDir = join(dir, "run");
  const stateDir = join(dir, "state");
  const tokenFile = join(dir, "questrade-token.json");
  writeFileSync(tokenFile, JSON.stringify({ refreshToken: "fixture-refresh-token-1" }));
  const fetchEnv = scenarioEnv(dir, {
    routes: [
      {
        method: "POST",
        url: "https://login.questrade.com/oauth2/token",
        responses: [{ body: readFixture("banks/questrade/token.json") }],
      },
      { url: apiServer + "v1/accounts", responses: [{ body: readFixture("banks/questrade/accounts.json") }] },
      ...["51234567", "51234568"].map((number) => ({
        url: apiServer + "v1/accounts/" + number + "/balances",
        responses: [{ body: readFixture("banks/questrade/balances-" + number + ".json") }],
      })),
    ],
  });
  const tokenRequests = () =>
    readFetchLog(fetchEnv.FAKE_FETCH_LOG).filter((request) => request.url.startsWith("https://login.questrade.com/"))
      .length;

  let importMode: ImportMode = "write";
  const importBodies: string[] = [];
  await fakeSocketServer(t, join(runDir, "writer-questrade", "service.sock"), (req, body, res) => {
    if (req.method !== "POST" || req.url !== "/snapshot") {
      res.writeHead(404).end();
      return;
    }
    importBodies.push(body);
    importReply(importMode, res);
  });

  const syncService = startService(t, "src/sync/server.ts", {
    ...fetchEnv,
    BANK_IMPORT_RUN_DIR: runDir,
    BANK_ID: "questrade",
    EXPECTED_ACCOUNTS: JSON.stringify([tfsa, margin]),
    STATE_DIR: stateDir,
    PROFILE_DIR: join(stateDir, "profile"),
    QUESTRADE_ACCOUNT_MAP: JSON.stringify({ [tfsa]: "51234567", [margin]: "51234568" }),
    QUESTRADE_TOKEN_FILE: tokenFile,
  });
  const socket = join(runDir, "questrade", "service.sock");
  await waitForFiles(syncService, [socket]);
  const feed = new MessageFeed<Status>("ws+unix://" + socket + ":/status");
  t.after(() => feed.close());
  await feed.opened();

  /** POST /schedule and wait for the sync it starts to finish. */
  async function scheduledSync() {
    const from = feed.messages.length;
    const reply = await socketRequest(socket, { path: "/schedule" });
    assert.ok(reply.status >= 200 && reply.status < 300, "status " + reply.status);
    const started = await feed.next((status) => status.phase === "working", from);
    return feed.next((status) => status.attempt === started.attempt && isFinished(status), from);
  }

  await t.test("a new viewer gets the current status straight away", async () => {
    const first = await feed.next(() => true);
    assert.equal(first.bank, "questrade");
    assert.equal(first.phase, "idle");
    assert.equal(first.revision, 0);
  });

  await t.test("POST /schedule runs a sync that sends Questrade balances to the YNAB service", async () => {
    const from = feed.messages.length;
    const done = await scheduledSync();
    assert.equal(done.phase, "done");
    assert.equal(done.connected, true);
    assert.equal(done.attention, false);
    assert.ok(!done.preview);
    assert.equal(done.problem, undefined);
    const seen = feed.messages.slice(from);
    assert.ok(seen.some((status) => status.phase === "fetching"));
    for (const [index, status] of seen.entries()) {
      if (index) assert.ok(status.revision > seen[index - 1]!.revision);
    }
    assert.equal(importBodies.length, 1);
    assert.deepEqual(syncResultIn(importBodies[0]!), expectedSyncResult);
    // The refresh token was spent and its replacement saved.
    assert.equal(
      JSON.parse(readFileSync(tokenFile, "utf8")).refreshToken,
      "fixture-refresh-token-2",
    );
    const saved = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8"));
    assert.equal(saved.phase, "done");
    assert.equal(saved.attempt, done.attempt);
  });

  await t.test("a command for an old sync or revision is ignored", async () => {
    const current = feed.messages.at(-1)!;
    const tokensBefore = tokenRequests();
    for (const stale of [
      { type: "start", attempt: "00000000-0000-4000-8000-000000000000", revision: current.revision },
      { type: "start", attempt: current.attempt, revision: current.revision - 1 },
    ]) {
      const from = feed.messages.length;
      feed.send(stale);
      const reply = await feed.next(() => true, from);
      assert.equal(reply.attempt, current.attempt);
      assert.equal(reply.revision, current.revision);
      assert.equal(reply.phase, "done");
    }
    await sleep(200);
    assert.equal(tokenRequests(), tokensBefore);
    assert.equal(importBodies.length, 1);
  });

  await t.test("a start for the current sync and revision runs a new sync", async () => {
    const current = feed.messages.at(-1)!;
    const from = feed.messages.length;
    feed.send({ type: "start", attempt: current.attempt, revision: current.revision });
    const started = await feed.next((status) => status.phase === "working", from);
    assert.notEqual(started.attempt, current.attempt);
    const done = await feed.next((status) => status.attempt === started.attempt && isFinished(status), from);
    assert.equal(done.phase, "done");
    assert.equal(importBodies.length, 2);
  });

  await t.test("when the YNAB service refuses the result, the sync fails as incomplete", async () => {
    importMode = "fail";
    const failed = await scheduledSync();
    assert.equal(failed.phase, "failed");
    assert.equal(failed.problem, "incomplete");
    assert.equal(failed.connected, true);
  });

  await t.test("when the YNAB service only previews, the sync is done with preview set", async () => {
    importMode = "preview";
    const done = await scheduledSync();
    assert.equal(done.phase, "done");
    assert.equal(done.preview, true);
    assert.equal(done.problem, undefined);
    importMode = "write";
  });

  await t.test("unknown HTTP routes get 404", async () => {
    const replies = await Promise.all([
      socketRequest(socket, { method: "GET", path: "/schedule" }),
      socketRequest(socket, { path: "/other" }),
    ]);
    assert.deepEqual(replies.map((reply) => reply.status), [404, 404]);
  });

  // Malformed commands are rejected by the update mode server (tests/update-mode/server.test.ts).
});
