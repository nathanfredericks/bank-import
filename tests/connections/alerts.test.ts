// Tests for "a connection needs attention on the connections page" notices: at most one a day, and none lost.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Status } from "../../src/shared/connection-status.ts";
import { shortTempDir } from "../helpers/services.ts";

// notify.ts reads these when it loads.
process.env.NOTIFICATIONS_ENABLED = "true";
process.env.PUSHOVER_TOKEN = "token";
process.env.PUSHOVER_USER = "user";
const { ConnectionAlerts } = await import("../../src/connections/alerts.ts");

const origin = "https://import.example.ts.net";
const HOUR = 3_600_000;

function status(bank: Status["bank"], change: Partial<Status>): Status {
  return {
    bank,
    attempt: "a",
    revision: 1,
    message: "",
    connected: false,
    attention: true,
    phase: "failed",
    ...change,
  } as Status;
}
const blocked = (bank: Status["bank"]) =>
  status(bank, { phase: "failed", problem: "blocked", message: "Blocked." });
const done = (bank: Status["bank"]) => status(bank, { phase: "done" });

// Records each Pushover message instead of sending it.
function capture(t: TestContext) {
  const sent: Record<string, string>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(Object.fromEntries(init.body as URLSearchParams));
    return new Response("{}");
  });
  return sent;
}

test("a second connection's issue inside the day waits and goes out with the next notice", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  const sent = capture(t);
  const path = join(shortTempDir(t), "connection-notices.json");
  const alerts = new ConnectionAlerts(path, origin);

  await alerts.statusChanged(blocked("bmo"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.title, "BMO syncs are paused");
  assert.equal(sent[0]?.url, origin + "/#bmo");

  t.mock.timers.tick(HOUR);
  await alerts.statusChanged(
    status("rogers-bank", { phase: "code", method: "Email", source: "schedule" }),
  );
  await alerts.statusChanged(blocked("nbdb"));
  assert.equal(sent.length, 1);
  await alerts.sendPending();
  assert.equal(sent.length, 1);

  t.mock.timers.tick(23 * HOUR);
  await alerts.sendPending();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.title, "2 connections need attention");
  assert.equal(
    sent[1]?.message,
    "Rogers Bank needs a code\nNBDB syncs are paused",
  );

  // Everything open has been sent; nothing more goes out until a new issue opens.
  t.mock.timers.tick(24 * HOUR);
  await alerts.sendPending();
  await alerts.statusChanged(blocked("bmo"));
  assert.equal(sent.length, 2);

  // A finished sync closes the issue, so the next one is new.
  await alerts.statusChanged(done("bmo"));
  await alerts.statusChanged(blocked("bmo"));
  assert.equal(sent.length, 3);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).open, {
    bmo: "notified",
    "rogers-bank": "notified",
    nbdb: "notified",
  });
});

test("an old notices file with true entries loads as notified", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  const sent = capture(t);
  const path = join(shortTempDir(t), "connection-notices.json");
  writeFileSync(path, JSON.stringify({ last: 0, open: { bmo: true } }));
  const alerts = new ConnectionAlerts(path, origin);
  await alerts.statusChanged(blocked("bmo"));
  await alerts.sendPending();
  assert.equal(sent.length, 0);
  await alerts.statusChanged(blocked("amex"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.title, "American Express Canada syncs are paused");
});

test("a scheduled sync that fails 3 times in a row sends a notice; owner-started failures don't count", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  const sent = capture(t);
  const alerts = new ConnectionAlerts(join(shortTempDir(t), "connection-notices.json"), origin);
  const failing = (failStreak: number, source: Status["source"] = "schedule") =>
    status("nbdb", {
      phase: "failed",
      problem: "unavailable",
      attention: false,
      source,
      failStreak,
      message: "Couldn’t connect to NBDB. Sync again to retry.",
    });

  await alerts.statusChanged(failing(1));
  await alerts.statusChanged(failing(2));
  // An owner-started failure keeps the streak where it was.
  await alerts.statusChanged(failing(2, "owner"));
  assert.equal(sent.length, 0);

  await alerts.statusChanged(failing(3));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.title, "NBDB sync failed 3 times in a row");
  assert.equal(sent[0]?.message, "Couldn’t connect to NBDB. Sync again to retry.");
  assert.equal(sent[0]?.url, origin + "/#nbdb");

  // Still failing: no second notice. A finished sync closes the issue.
  t.mock.timers.tick(25 * HOUR);
  await alerts.statusChanged(failing(4));
  assert.equal(sent.length, 1);
  await alerts.statusChanged(done("nbdb"));
  await alerts.statusChanged(failing(3));
  assert.equal(sent.length, 2);
});
