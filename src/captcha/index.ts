import { setTimeout as delay } from "node:timers/promises";
import type { Page, Route } from "playwright";
import { ConnectionError } from "../banks/connection-errors.ts";
import {
  CaptchaClient,
  CaptchaError,
  captchaConfig,
  taskForChallenge,
} from "./client.ts";
import {
  detectCaptcha,
  readPageFacts,
  type CaptchaChallenge,
  type PageFacts,
} from "./detect.ts";
import { applyVisibleToken, rewriteBody, rewriteHeaders } from "./inject.ts";

export type CaptchaSolution = {
  challenge: CaptchaChallenge;
  token: string;
  taskId: string;
};

export type CaptchaOptions = {
  bank: string;
  signal: AbortSignal;
  onProgress?: (text: string) => void;
};

export function captchaBlocked(error: unknown): never {
  if (error instanceof CaptchaError) {
    throw new ConnectionError("blocked", error.message);
  }
  throw error;
}

function withoutContentLength(headers: Record<string, string>) {
  const next = { ...headers };
  delete next["content-length"];
  return next;
}

// Rewrites only the first request selected by the bank's exact origin and path that carries
// a token field. reCAPTCHA tokens are single use, so later requests continue unchanged.
export async function installCaptchaToken(
  page: Page,
  matcher: (url: URL) => boolean,
  solution: CaptchaSolution,
  fields?: string[],
) {
  let used = false;
  const handler = async (route: Route) => {
    if (used) return route.continue();
    const request = route.request();
    if (!matcher(new URL(request.url()))) return route.continue();
    const body = request.postData();
    const contentType = request.headers()["content-type"];
    const rewritten = rewriteBody(body, contentType, solution.token, fields);
    let headers = rewriteHeaders(request.headers(), solution.token);
    if (rewritten !== null) {
      headers = headers
        ? withoutContentLength(headers)
        : withoutContentLength(request.headers());
    }
    if (rewritten === null && !headers) return route.continue();
    used = true;
    await route.continue({
      ...(rewritten !== null ? { postData: rewritten } : {}),
      ...(headers ? { headers } : {}),
    });
  };
  await page.route("**/*", handler);
  return () => page.unroute("**/*", handler);
}

export class CaptchaRun {
  private readonly config = captchaConfig();
  private readonly page: Page;
  private readonly options: CaptchaOptions;
  private readonly client?: CaptchaClient;
  private cached?: CaptchaSolution;
  private attachedToken?: string;
  private detach?: () => Promise<void>;
  private lastCheck = 0;
  private solves = 0;

  constructor(page: Page, options: CaptchaOptions) {
    this.page = page;
    this.options = options;
    if (this.config.enabled && this.config.apiKey) {
      this.client = new CaptchaClient({ apiKey: this.config.apiKey });
    }
  }

  async solveIfPresent(
    signal = this.options.signal,
  ): Promise<CaptchaSolution | null> {
    signal.throwIfAborted();
    if (!this.config.enabled) return null;
    if (this.cached) return this.cached;
    const now = Date.now();
    if (now - this.lastCheck < 500) return null;
    this.lastCheck = now;

    let facts: PageFacts;
    try {
      facts = await readPageFacts(this.page);
    } catch {
      // A navigation can replace the execution context while the bank page is settling.
      if (signal.aborted) throw signal.reason;
      return this.cached ?? null;
    }
    const challenge = detectCaptcha(facts);
    if (!challenge) return null;
    if (!this.client) {
      throw new CaptchaError("config", "CAPTCHA_API_KEY is not configured.");
    }
    if (this.solves >= this.config.maxSolves) {
      throw new CaptchaError(
        "config",
        "The CAPTCHA solve limit was reached for this attempt.",
      );
    }

    this.options.onProgress?.("Solving the bank's verification challenge");
    const balance = await this.client.balance(signal);
    if (balance < this.config.minBalanceUsd) {
      throw new CaptchaError(
        "balance",
        "The 2Captcha balance is too low to solve a CAPTCHA.",
      );
    }

    const started = Date.now();
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.solves >= this.config.maxSolves) break;
      this.solves += 1;
      try {
        const solved = await this.client.solve(
          taskForChallenge(challenge, facts.url),
          {
            signal,
            timeoutMs: this.config.timeoutMs,
            onProgress: () =>
              this.options.onProgress?.(
                "Solving the bank's verification challenge",
              ),
          },
        );
        const solution = { challenge, ...solved };
        this.cached = solution;
        await applyVisibleToken(this.page, challenge, solved.token);
        console.error(
          JSON.stringify({
            event: "captcha_solved",
            bank: this.options.bank,
            provider: challenge.provider,
            taskId: solved.taskId,
            durationMs: Date.now() - started,
          }),
        );
        return solution;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        lastError = error;
        if (!(error instanceof CaptchaError) || error.reason !== "unsolvable") {
          break;
        }
        if (attempt === 0) {
          await delay(5_000, undefined, { signal });
        }
      }
    }
    if (signal.aborted) throw signal.reason;
    const reason =
      lastError instanceof CaptchaError ? lastError.reason : "unsolvable";
    console.error(
      JSON.stringify({
        event: "captcha_failed",
        bank: this.options.bank,
        provider: challenge.provider,
        reason,
        durationMs: Date.now() - started,
      }),
    );
    throw lastError;
  }

  async attach(
    matcher: (url: URL) => boolean,
    fields?: string[],
  ) {
    if (!this.cached || this.cached.token === this.attachedToken) return;
    await this.detach?.().catch(() => {});
    this.detach = await installCaptchaToken(
      this.page,
      matcher,
      this.cached,
      fields,
    );
    this.attachedToken = this.cached.token;
  }

  async solveAndAttach(
    matcher: (url: URL) => boolean,
    fields?: string[],
    signal = this.options.signal,
  ) {
    const solution = await this.solveIfPresent(signal);
    if (solution) await this.attach(matcher, fields);
    return solution;
  }
}
