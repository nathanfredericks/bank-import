import { setTimeout as delay } from "node:timers/promises";
import type { CaptchaChallenge } from "./detect.ts";

export type CaptchaConfig = {
  enabled: boolean;
  apiKey?: string;
  maxSolves: number;
  timeoutMs: number;
  minBalanceUsd: number;
  baseUrl: string;
};

export type CaptchaTask = {
  type: string;
  websiteURL: string;
  websiteKey: string;
  pageAction?: string;
  minScore?: number;
  isInvisible?: boolean;
  recaptchaDataSValue?: string;
  enterprisePayload?: Record<string, string>;
};

export type CaptchaReason = "unsolvable" | "balance" | "config" | "timeout";

export class CaptchaError extends Error {
  readonly reason: CaptchaReason;

  constructor(reason: CaptchaReason, message: string) {
    super(message);
    this.name = "CaptchaError";
    this.reason = reason;
  }
}

function positiveInt(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function captchaConfig(
  env: NodeJS.ProcessEnv = process.env,
): CaptchaConfig {
  return {
    enabled: env.CAPTCHA_ENABLED === "true",
    apiKey: env.CAPTCHA_API_KEY,
    maxSolves: positiveInt(env.CAPTCHA_MAX_SOLVES_PER_ATTEMPT, 2),
    timeoutMs: positiveInt(env.CAPTCHA_TIMEOUT_MS, 75_000),
    minBalanceUsd: nonNegativeNumber(env.CAPTCHA_MIN_BALANCE_USD, 0.1),
    baseUrl: "https://api.2captcha.com",
  };
}

export function taskForChallenge(
  challenge: CaptchaChallenge,
  pageUrl: string,
): CaptchaTask {
  const common = { websiteURL: pageUrl, websiteKey: challenge.websiteKey };
  switch (challenge.provider) {
    case "recaptcha-v2":
      return {
        type: "RecaptchaV2TaskProxyless",
        ...common,
        ...(challenge.isInvisible ? { isInvisible: true } : {}),
        ...(challenge.dataS ? { recaptchaDataSValue: challenge.dataS } : {}),
      };
    case "recaptcha-v3":
      return {
        type: "RecaptchaV3TaskProxyless",
        ...common,
        pageAction: challenge.action ?? "login",
        minScore: challenge.minScore ?? 0.9,
      };
    case "recaptcha-enterprise":
      if (challenge.action || challenge.minScore) {
        return {
          type: "RecaptchaV3EnterpriseTaskProxyless",
          ...common,
          pageAction: challenge.action ?? "login",
          minScore: challenge.minScore ?? 0.9,
          ...(challenge.enterprisePayload
            ? { enterprisePayload: challenge.enterprisePayload }
            : {}),
        };
      }
      return {
        type: "RecaptchaV2EnterpriseTaskProxyless",
        ...common,
        ...(challenge.isInvisible ? { isInvisible: true } : {}),
        ...(challenge.enterprisePayload
          ? { enterprisePayload: challenge.enterprisePayload }
          : {}),
      };
    case "image":
      throw new CaptchaError(
        "config",
        "An image CAPTCHA was found but image solving is not enabled.",
      );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorCode(value: unknown) {
  return isRecord(value) && typeof value.errorCode === "string"
    ? value.errorCode
    : "";
}

function errorDescription(value: unknown, fallback: string) {
  return isRecord(value) && typeof value.errorDescription === "string"
    ? value.errorDescription
    : fallback;
}

function mapError(data: unknown, apiKey: string): CaptchaError {
  const code = errorCode(data);
  const description = redactSecrets(
    errorDescription(data, code || "2Captcha request failed."),
    [apiKey],
  );
  switch (code) {
    case "ERROR_ZERO_BALANCE":
      return new CaptchaError("balance", "The 2Captcha balance is empty.");
    case "ERROR_KEY_DOES_NOT_EXIST":
    case "ERROR_WRONG_USER_KEY":
    case "ERROR_IP_NOT_ALLOWED":
    case "ERROR_IP_BLOCKED":
    case "ERROR_ACCOUNT_SUSPENDED":
    case "ERROR_BAD_PARAMETERS":
    case "ERROR_TASK_NOT_SUPPORTED":
    case "ERROR_RECAPTCHA_INVALID_SITEKEY":
      return new CaptchaError("config", description);
    case "ERROR_CAPTCHA_UNSOLVABLE":
    case "ERROR_NO_SLOT_AVAILABLE":
    case "ERROR_BAD_DUPLICATES":
      return new CaptchaError("unsolvable", description);
    default:
      return new CaptchaError("unsolvable", description);
  }
}

export function redactSecrets(text: string, secrets: Array<string | undefined>) {
  let safe = text;
  for (const secret of secrets) {
    if (secret) safe = safe.replaceAll(secret, "[redacted]");
  }
  return safe
    .replace(
      /((?:g-recaptcha-response|recaptchaToken|recaptcha_token|Captcha|token)\s*[=:]\s*)[^&\s,}]+/gi,
      "$1[redacted]",
    )
    .replace(
      /("(?:g-recaptcha-response|recaptchaToken|recaptcha_token|Captcha|token)"\s*:\s*)"[^"]*"/g,
      '$1"[redacted]"',
    );
}

export class CaptchaClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;

  constructor(options: {
    apiKey: string;
    baseUrl?: string;
    pollIntervalMs?: number;
  }) {
    if (!options.apiKey) {
      throw new CaptchaError("config", "CAPTCHA_API_KEY is not configured.");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.2captcha.com").replace(
      /\/$/,
      "",
    );
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
  }

  private async post(
    path: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const response = await fetch(this.baseUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientKey: this.apiKey, ...body }),
      signal,
    });
    const data: unknown = await response.json().catch(() => undefined);
    if (!isRecord(data)) {
      throw new CaptchaError(
        "config",
        "2Captcha returned an unreadable response.",
      );
    }
    if (data.errorId !== 0) throw mapError(data, this.apiKey);
    return data;
  }

  async balance(signal: AbortSignal): Promise<number> {
    const data = await this.post("/getBalance", {}, signal);
    const value =
      typeof data.balance === "string" ? Number(data.balance) : data.balance;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new CaptchaError(
        "config",
        "2Captcha did not return a usable balance.",
      );
    }
    return value;
  }

  async solve(
    task: CaptchaTask,
    options: {
      signal: AbortSignal;
      timeoutMs: number;
      onProgress?: () => void;
    },
  ): Promise<{ token: string; taskId: string }> {
    const created = await this.post("/createTask", { task }, options.signal);
    const taskId = Number(created.taskId);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      throw new CaptchaError("config", "2Captcha did not return a task ID.");
    }
    const deadline = Date.now() + options.timeoutMs;
    for (;;) {
      const result = await this.post(
        "/getTaskResult",
        { taskId },
        options.signal,
      );
      if (result.status === "ready") {
        const solution = result.solution;
        const token = isRecord(solution)
          ? typeof solution.gRecaptchaResponse === "string"
            ? solution.gRecaptchaResponse
            : typeof solution.token === "string"
              ? solution.token
              : undefined
          : undefined;
        if (!token) {
          throw new CaptchaError(
            "unsolvable",
            "2Captcha returned no CAPTCHA token.",
          );
        }
        return { token, taskId: String(taskId) };
      }
      if (result.status !== "processing") {
        throw new CaptchaError(
          "unsolvable",
          "2Captcha returned an unexpected task status.",
        );
      }
      if (Date.now() >= deadline) {
        throw new CaptchaError(
          "timeout",
          "2Captcha did not finish before the CAPTCHA timeout.",
        );
      }
      options.onProgress?.();
      await delay(
        Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())),
        undefined,
        { signal: options.signal },
      );
    }
  }
}
