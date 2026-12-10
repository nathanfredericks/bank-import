// Unit tests for CloakBrowser licence errors, the fingerprint seed and the shared browser seat.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CloakBrowserLicenseError } from "cloakbrowser";
import { takeSeat } from "../../src/banks/browser-seat.ts";
import {
  fingerprintSeed,
  isSeatTaken,
  licenseFailure,
} from "../../src/banks/browser.ts";

test("a taken seat is unavailable; a refused key is blocked; other errors are not licence errors", () => {
  const busy = new CloakBrowserLicenseError(
    "CloakBrowser Pro: session limit reached for your plan.",
  );
  const refused = new CloakBrowserLicenseError(
    "CloakBrowser Pro: license key is invalid, expired, or missing.",
  );
  assert.equal(licenseFailure(busy)?.reason, "unavailable");
  assert.equal(licenseFailure(refused)?.reason, "blocked");
  assert.equal(licenseFailure(new Error("Target closed")), undefined);
});

test("without BROWSER_SEAT_FILE the seat is free at once", async () => {
  const seat = await takeSeat(new AbortController().signal, () => {
    throw new Error("Should not wait");
  }, "");
  seat.release();
});

const hasFlock = spawnSync("flock", ["--version"]).status === 0;

test("one bank holds the seat at a time, and an abort frees a waiter", {
  skip: !hasFlock && "flock is not installed",
}, async () => {
  const folder = mkdtempSync(join(tmpdir(), "seat-"));
  const file = join(folder, "lock");
  try {
    const first = await takeSeat(new AbortController().signal, undefined, file);

    let waited = false;
    const second = takeSeat(
      new AbortController().signal,
      () => (waited = true),
      file,
    );
    const giveUp = new AbortController();
    const third = takeSeat(giveUp.signal, undefined, file);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(waited, true);
    giveUp.abort();
    await assert.rejects(third);

    first.release();
    const held = await second;
    held.release();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a bank holds `want` while it waits for the seat and while it has it", {
  skip: !hasFlock && "flock is not installed",
}, async () => {
  const folder = mkdtempSync(join(tmpdir(), "seat-"));
  const file = join(folder, "lock");
  const want = join(folder, "want");
  // What OpenBot asks: can it take `want` exclusively, i.e. does no bank want the browser?
  const nobodyWants = () =>
    spawnSync("flock", ["--nonblock", "--exclusive", want, "true"]).status === 0;
  const other = spawn("flock", [file, "-c", "echo held; exec cat"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    await new Promise((resolve) => other.stdout.once("data", resolve));
    assert.equal(nobodyWants(), true);

    const seat = takeSeat(new AbortController().signal, undefined, file);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(nobodyWants(), false, "waiting");

    other.stdin.end();
    const held = await seat;
    assert.equal(nobodyWants(), false, "holding");

    held.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(nobodyWants(), true, "released");
  } finally {
    other.kill();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("only a session-limit refusal counts as a taken licence seat", () => {
  assert.equal(
    isSeatTaken(
      new CloakBrowserLicenseError(
        "CloakBrowser Pro: session limit reached for your plan.",
      ),
    ),
    true,
  );
  assert.equal(
    isSeatTaken(
      new CloakBrowserLicenseError(
        "CloakBrowser Pro: license key is invalid, expired, or missing.",
      ),
    ),
    false,
  );
  assert.equal(isSeatTaken(new Error("session limit reached")), false);
});

test("a profile keeps the fingerprint seed it started with", async () => {
  const profile = mkdtempSync(join(tmpdir(), "bank-profile-"));
  try {
    const first = await fingerprintSeed(profile);
    assert.match(first, /^\d{5}$/);
    assert.equal(await fingerprintSeed(profile), first);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});
