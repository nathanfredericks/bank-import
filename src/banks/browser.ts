import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import { required } from "../shared/env.ts";
import type { BankId } from "../shared/banks.ts";
import { BankReadError } from "./Bank.ts";
import { halifaxTimeZone } from "../shared/dates.ts";

const profileDir = required("PROFILE_DIR");
const xDisplay = process.env.DISPLAY;
const executablePath = process.env.BROWSER_EXECUTABLE_PATH || undefined;
const launchArgs = commaList(process.env.BROWSER_LAUNCH_ARGS);
const ignoreDefaultArgs = commaList(process.env.BROWSER_IGNORE_DEFAULT_ARGS);
const proxyServer = process.env.BROWSER_PROXY_SERVER;
const inheritedEnvironment = ["PATH", "HOME", "TMPDIR", "XAUTHORITY", "LANG"];

type Display = { name?: string; release?: () => void };
export type WorkerBrowser = { parkedPage?: Page };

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

function commaList(value: string | undefined) {
  return value
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function openContext(signal: AbortSignal, worker: WorkerBrowser) {
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {};
  for (const name of inheritedEnvironment) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const screen = await startDisplay(signal);
  if (screen.name) env.DISPLAY = screen.name;
  const context = await chromium
    .launchPersistentContext(profileDir, {
      headless: false,
      viewport: null,
      handleSIGINT: false,
      handleSIGTERM: false,
      chromiumSandbox: true,
      acceptDownloads: false,
      env,
      timezoneId: halifaxTimeZone,
      executablePath,
      args: launchArgs,
      ignoreDefaultArgs,
      proxy: proxyServer ? { server: proxyServer } : undefined,
    })
    .catch(() => {
      screen.release?.();
      throw new BankReadError(
        "Could not start sandboxed Chromium. " +
          "Check the browser installation, display and profile.",
      );
    });
  context.once("close", () => {
    if (worker.parkedPage?.context() === context) delete worker.parkedPage;
    screen.release?.();
  });
  return context;
}

function isParked(worker: WorkerBrowser, context: BrowserContext) {
  return worker.parkedPage?.context() === context;
}

// Leaves the page ready for the next read, or throws when it cannot be kept.
type Park = (page: Page, signal: AbortSignal) => Promise<void>;

const parkBlank: Park = async (page, signal) => {
  await page.goto("about:blank", { waitUntil: "load", signal });
  signal.throwIfAborted();
  const pages = page.context().pages();
  if (pages.length !== 1 || pages[0] !== page || page.url() !== "about:blank") {
    throw new Error("Bank page was not left blank");
  }
};

async function parkPage(
  worker: WorkerBrowser,
  page: Page,
  signal: AbortSignal,
  park: Park,
) {
  signal.throwIfAborted();
  await park(page, signal);
  worker.parkedPage = page;
}

export async function withBankPage<T>(
  bank: BankId,
  read: (page: Page) => Promise<T>,
  signal: AbortSignal,
  worker: WorkerBrowser,
  parkOnReadError: (error: unknown) => boolean,
  park: Park = parkBlank,
) {
  if (worker.parkedPage?.isClosed()) await worker.parkedPage.context().close();
  const previous = worker.parkedPage;
  delete worker.parkedPage;
  const context = previous?.context() ?? (await openContext(signal, worker));
  const stop = () => {
    void context.close().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const page = previous ?? context.pages()[0] ?? (await context.newPage());
    const result = await read(page).catch(async (error: unknown) => {
      if (!signal.aborted && parkOnReadError(error)) {
        await parkPage(worker, page, signal, park).catch(() => {});
      }
      throw error;
    });
    signal.throwIfAborted();
    try {
      await parkPage(worker, page, signal, park);
    } catch {
      signal.throwIfAborted();
      // A complete snapshot is more important than keeping the warm tab.
      console.error(
        JSON.stringify({ event: "bank_browser_park_failed", bank }),
      );
    }
    return result;
  } finally {
    signal.removeEventListener("abort", stop);
    if (!isParked(worker, context)) await context.close();
  }
}
