// Starts CloakBrowser (patched Chromium) with the saved browser profile, and Xvfb on Linux.
// Only one bank's browser runs at a time (see browser-seat.ts); it closes after each sync,
// so the profile also keeps the browser's fingerprint seed and the bank's session cookies.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CloakBrowserLicenseError,
  launchPersistentContext,
} from "cloakbrowser";
import type { BrowserContext, Page } from "playwright-core";
import { required } from "../shared/env.ts";
import { halifaxTimeZone } from "../shared/dates.ts";
import { takeSeat } from "./browser-seat.ts";
import { ConnectionError } from "./connection-errors.ts";
import { failures } from "../shared/messages.ts";

const xDisplay = process.env.DISPLAY;
const proxyServer = process.env.BROWSER_PROXY_SERVER;
const inheritedEnvironment = [
  "PATH",
  "HOME",
  "TMPDIR",
  "XAUTHORITY",
  "LANG",
  "CLOAKBROWSER_LICENSE_KEY",
];

type Display = { name?: string; release?: () => void };

async function startDisplay(signal: AbortSignal): Promise<Display> {
  signal.throwIfAborted();
  if (process.platform === "darwin") return {};
  if (xDisplay) return { name: xDisplay };
  const display = spawn(
    "Xvfb",
    ["-displayfd", "1", "-nolisten", "tcp", "-screen", "0", "1280x960x24"],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const release = () => {
    display.kill();
  };
  const ready = new AbortController();
  try {
    const waiting = AbortSignal.any([
      signal,
      ready.signal,
      AbortSignal.timeout(10_000),
    ]);
    const [chunk] = await Promise.race([
      once(display.stdout, "data", { signal: waiting }),
      once(display, "exit", { signal: waiting }).then((): never => {
        throw new Error("Bank display could not start");
      }),
    ]);
    const number = String(chunk).trim();
    if (!/^\d+$/.test(number)) {
      throw new Error("Bank display did not report its number");
    }
    return { name: ":" + number, release };
  } catch (error) {
    release();
    throw error;
  } finally {
    ready.abort();
  }
}

async function openContext(signal: AbortSignal) {
  // Read here, not at import, so tests can load bank classes without a browser profile.
  const profileDir = required("PROFILE_DIR");
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {};
  for (const name of inheritedEnvironment) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const screen = await startDisplay(signal);
  if (screen.name) env.DISPLAY = screen.name;
  // Timezone and locale go through CloakBrowser's binary flags, not Playwright's
  // detectable emulation. CloakBrowser adds the licence key and status file to `env`.
  const seed = await fingerprintSeed(profileDir);
  const context = await launchPersistentContext({
    userDataDir: profileDir,
    args: ["--fingerprint=" + seed],
    headless: false,
    humanize: true,
    timezone: halifaxTimeZone,
    locale: "en-CA",
    proxy: proxyServer || undefined,
    launchOptions: {
      env,
      handleSIGINT: false,
      handleSIGTERM: false,
      acceptDownloads: false,
    },
  }).catch((error: unknown) => {
    screen.release?.();
    if (error instanceof CloakBrowserLicenseError) throw error;
    throw new Error(
      "Could not start CloakBrowser. " +
        "Check the browser installation, display and profile.",
    );
  });
  context.once("close", () => {
    screen.release?.();
  });
  await restoreSessionCookies(context, profileDir);
  return { context, display: screen.name };
}

// CloakBrowser picks a new fingerprint on every launch unless given a seed, and banks
// remember a device by its fingerprint. So each profile keeps the seed it started with.
export async function fingerprintSeed(profileDir: string) {
  const file = join(profileDir, "fingerprint-seed");
  const saved = (await readFile(file, "utf8").catch(() => "")).trim();
  if (/^\d{5}$/.test(saved)) return saved;
  const seed = String(randomInt(10_000, 100_000));
  await writeFile(file, seed, { mode: 0o600 });
  return seed;
}

// Chromium drops cookies without an expiry when it closes, and banks keep their signed-in
// session in those. They are saved in the profile before closing and put back at launch.
function sessionCookieFile(profileDir: string) {
  return join(profileDir, "session-cookies.json");
}

async function restoreSessionCookies(context: BrowserContext, profileDir: string) {
  const saved = await readFile(sessionCookieFile(profileDir), "utf8").catch(() => "");
  if (!saved) return;
  await context.addCookies(JSON.parse(saved)).catch(() => {});
}

async function saveSessionCookies(context: BrowserContext, profileDir: string) {
  const cookies = await context.cookies();
  const session = cookies.filter((cookie) => cookie.expires === -1);
  await writeFile(sessionCookieFile(profileDir), JSON.stringify(session), {
    mode: 0o600,
  });
}

// The sync error for CloakBrowser refusing its licence, at launch or on first use.
// A taken seat or an unreachable licence server passes; a bad key or setup needs the owner.
export function licenseFailure(error: unknown) {
  if (!(error instanceof CloakBrowserLicenseError)) return undefined;
  if (/invalid, expired|local configuration/.test(error.message)) {
    return new ConnectionError("blocked", failures.browserLicense);
  }
  return new ConnectionError("unavailable", failures.browserBusy);
}

export type Tab = {
  page: Page;
  // The X display the browser draws on, for the live view. None on macOS.
  display?: string;
  // Closes the browser and frees the seat.
  release(): Promise<void>;
};

// Takes the browser seat, then starts CloakBrowser with the saved profile.
// Aborting closes the browser. `waiting` runs if another bank holds the seat.
export async function openTab(
  signal: AbortSignal,
  waiting?: () => void,
): Promise<Tab> {
  const seat = await takeSeat(signal, waiting);
  let opened: Awaited<ReturnType<typeof openLicensed>>;
  try {
    opened = await openLicensed(signal);
  } catch (error) {
    seat.release();
    throw error;
  }
  const { context, display, page } = opened;
  const closeOnAbort = () => {
    void context.close().catch(() => {});
  };
  signal.addEventListener("abort", closeOnAbort, { once: true });
  const release = async () => {
    signal.removeEventListener("abort", closeOnAbort);
    try {
      await saveSessionCookies(context, required("PROFILE_DIR")).catch(() => {});
      await context.close();
    } finally {
      seat.release();
    }
  };
  return { page, display, release };
}

// The flock is free the moment a browser dies, but the licence server keeps a killed
// browser's seat for up to 4 minutes (CloakBrowser's message for exit 76). So while this
// bank holds the flock, a "session limit" refusal is that stale seat: wait it out.
const staleSeatMs = 300_000;
const staleSeatRetryMs = 15_000;

export function isSeatTaken(error: unknown) {
  return (
    error instanceof CloakBrowserLicenseError &&
    /session limit/.test(error.message)
  );
}

async function openLicensed(signal: AbortSignal) {
  const giveUpAt = Date.now() + staleSeatMs;
  for (;;) {
    let context: BrowserContext | undefined;
    try {
      const opened = await openContext(signal);
      context = opened.context;
      const page = context.pages()[0] ?? (await context.newPage());
      // The binary refuses an over-cap seat just after the CDP handshake, and the
      // wrapper reports it on the next call, so make one after a short pause.
      await sleep(3_000, undefined, { signal });
      await page.evaluate("1");
      return { ...opened, page };
    } catch (error) {
      await context?.close().catch(() => {});
      if (!isSeatTaken(error) || Date.now() + staleSeatRetryMs > giveUpAt) {
        throw error;
      }
      await sleep(staleSeatRetryMs, undefined, { signal });
    }
  }
}
