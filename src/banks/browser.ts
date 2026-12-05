// Starts Chrome with the saved browser profile (and Xvfb on Linux) and keeps one tab open between syncs.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { required } from "../shared/env.ts";
import { halifaxTimeZone } from "../shared/dates.ts";

const xDisplay = process.env.DISPLAY;
const executablePath = process.env.BROWSER_EXECUTABLE_PATH || undefined;
const launchArgs = commaList(process.env.BROWSER_LAUNCH_ARGS);
const ignoreDefaultArgs = commaList(process.env.BROWSER_IGNORE_DEFAULT_ARGS);
const proxyServer = process.env.BROWSER_PROXY_SERVER;
const inheritedEnvironment = ["PATH", "HOME", "TMPDIR", "XAUTHORITY", "LANG"];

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

function commaList(value: string | undefined) {
  return value
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);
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
      throw new Error(
        "Could not start sandboxed Chromium. " +
          "Check the browser installation, display and profile.",
      );
    });
  context.once("close", () => {
    if (keptPage?.context() === context) keptPage = undefined;
    screen.release?.();
  });
  return context;
}

// The tab kept open between syncs, so the next sync can reuse the bank's signed-in page.
let keptPage: Page | undefined;

export type Tab = {
  page: Page;
  // Keeps the tab open for the next sync instead of closing the browser on release().
  keep(): void;
  // Closes the browser unless keep() was called.
  release(): Promise<void>;
};

// Reuses the kept tab, or starts Chrome with the saved profile. Aborting closes the browser.
export async function openTab(signal: AbortSignal): Promise<Tab> {
  if (keptPage?.isClosed()) await keptPage.context().close();
  const previous = keptPage;
  keptPage = undefined;
  const context = previous?.context() ?? (await openContext(signal));
  const closeOnAbort = () => {
    void context.close().catch(() => {});
  };
  signal.addEventListener("abort", closeOnAbort, { once: true });
  let kept = false;
  const release = async () => {
    signal.removeEventListener("abort", closeOnAbort);
    if (!kept) await context.close();
  };
  try {
    signal.throwIfAborted();
    const page = previous ?? context.pages()[0] ?? (await context.newPage());
    return {
      page,
      keep() {
        kept = true;
        keptPage = page;
      },
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}

// Leaves the tab on about:blank, the only tab in the browser, ready for the next sync.
export async function parkOnBlankPage(page: Page, signal: AbortSignal) {
  await page.goto("about:blank", { waitUntil: "load", signal });
  signal.throwIfAborted();
  const pages = page.context().pages();
  if (pages.length !== 1 || pages[0] !== page || page.url() !== "about:blank") {
    throw new Error("Bank page was not left blank");
  }
}

// Closes the kept tab's browser, if there is one.
export function closeBrowser() {
  return keptPage?.context().close();
}
