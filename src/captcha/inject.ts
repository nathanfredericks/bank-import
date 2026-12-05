import type { Page } from "playwright";
import type { CaptchaChallenge } from "./detect.ts";

const defaultFields = [
  "g-recaptcha-response",
  "recaptchaToken",
  "recaptcha_token",
  "recaptchaResponse",
  "captcha",
  "Captcha",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function replaceInValue(
  value: unknown,
  fields: Set<string>,
  token: string,
): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      if (replaceInValue(item, fields, token)) changed = true;
    }
    return changed;
  }
  if (!isRecord(value)) return false;
  let changed = false;
  for (const [key, child] of Object.entries(value)) {
    if (fields.has(key)) {
      value[key] = token;
      changed = true;
    } else if (replaceInValue(child, fields, token)) {
      changed = true;
    }
  }
  return changed;
}

export function rewriteBody(
  body: string | null,
  contentType: string | undefined,
  token: string,
  fields: string[] = defaultFields,
): string | null {
  if (!body) return null;
  const selected = new Set(fields);
  if (
    contentType?.includes("application/json") ||
    body.trimStart().startsWith("{")
  ) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return null;
    }
    return replaceInValue(parsed, selected, token)
      ? JSON.stringify(parsed)
      : null;
  }
  if (
    contentType?.includes("application/x-www-form-urlencoded") ||
    (!contentType && body.includes("="))
  ) {
    const params = new URLSearchParams(body);
    let changed = false;
    for (const field of selected) {
      if (!params.has(field)) continue;
      params.set(field, token);
      changed = true;
    }
    return changed ? params.toString() : null;
  }
  return null;
}

export function rewriteHeaders(
  headers: Record<string, string>,
  token: string,
): Record<string, string> | null {
  let changed = false;
  const next = { ...headers };
  for (const key of Object.keys(next)) {
    if (
      /^(x-)?recaptcha-token$/i.test(key) ||
      key.toLowerCase() === "g-recaptcha-response"
    ) {
      next[key] = token;
      changed = true;
    }
  }
  if (!changed) return null;
  delete next["content-length"];
  return next;
}

export async function applyVisibleToken(
  page: Page,
  challenge: CaptchaChallenge,
  token: string,
) {
  if (
    challenge.provider !== "recaptcha-v2" &&
    challenge.provider !== "recaptcha-enterprise"
  ) {
    return false;
  }
  const callback = challenge.callback;
  const apply = ({ value, callback }: { value: string; callback?: string }) => {
      const fields = Array.from(
        document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>(
          'textarea[name="g-recaptcha-response"], #g-recaptcha-response',
        ),
      );
      for (const field of fields) {
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const handler = callback
        ? (window as unknown as Record<string, unknown>)[callback]
        : undefined;
      if (typeof handler === "function") {
        (handler as (token: string) => void)(value);
        return true;
      }
      return fields.length > 0;
    };
  try {
    return await page.evaluate(apply, { value: token, callback });
  } catch {
    // Some login pages replace eval with a throwing shim. CDP Runtime.evaluate
    // still runs the same assignment without going through the page's eval.
    const session = await page.context().newCDPSession(page);
    try {
      const expression = `(${apply.toString()})(${JSON.stringify({ value: token, callback })})`;
      const result = (await session.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      if (result.exceptionDetails) return false;
      return result.result?.value === true;
    } finally {
      await session.detach().catch(() => {});
    }
  }
}
