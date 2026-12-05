// Tests for captcha handling inside bank sign-in (removed in Phase 2).
import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { CaptchaError } from "../../src/captcha/client.ts";
import { detectCaptcha } from "../../src/captcha/detect.ts";
import { CaptchaRun, captchaBlocked } from "../../src/captcha/index.ts";
import { rewriteBody } from "../../src/captcha/inject.ts";
import { ConnectionError } from "../../src/banks/connection-errors.ts";

const siteKey = "6L" + "b".repeat(38);

test("Tangerine's Captcha field is replaced in its sign-in body", () => {
  assert.equal(
    rewriteBody(
      JSON.stringify({ command: "Next", Captcha: null }),
      "application/json",
      "TOKEN",
      ["Captcha"],
    ),
    JSON.stringify({ command: "Next", Captcha: "TOKEN" }),
  );
});

test("American Express form sign-in receives the token", () => {
  assert.equal(
    rewriteBody(
      "request_type=login&UserID=example&recaptchaToken=old",
      "application/x-www-form-urlencoded",
      "TOKEN",
    ),
    "request_type=login&UserID=example&recaptchaToken=TOKEN",
  );
});

test("Akamai signals alone never become a CAPTCHA challenge", () => {
  assert.equal(
    detectCaptcha({
      url: "https://client.bnc.ca/nbdb/login",
      scripts: ["https://client.bnc.ca/akamai/sensor.js"],
      inlineScripts: ["var _abck = 'value'; var bm_sz = 'value';"] ,
      widgets: [],
      hasResponseField: false,
      grecaptcha: false,
      enterprise: false,
    }),
    null,
  );
});

test("Rogers mobile body without a token field is untouched", () => {
  assert.equal(
    rewriteBody('{"channel":201,"username":"example"}', "application/json", "TOKEN"),
    null,
  );
});

test("a disabled solver never reads the page", async () => {
  const previous = process.env.CAPTCHA_ENABLED;
  process.env.CAPTCHA_ENABLED = "false";
  try {
    let touched = false;
    const page = new Proxy({} as Page, {
      get() {
        touched = true;
        throw new Error("page should not be read");
      },
    });
    const run = new CaptchaRun(page, {
      bank: "test",
      signal: new AbortController().signal,
    });
    assert.equal(await run.solveIfPresent(), null);
    assert.equal(touched, false);
  } finally {
    if (previous === undefined) delete process.env.CAPTCHA_ENABLED;
    else process.env.CAPTCHA_ENABLED = previous;
  }
});

test("an enabled solver without a key fails before any request", async () => {
  const previousEnabled = process.env.CAPTCHA_ENABLED;
  const previousKey = process.env.CAPTCHA_API_KEY;
  process.env.CAPTCHA_ENABLED = "true";
  delete process.env.CAPTCHA_API_KEY;
  try {
    const page = {
      evaluate: async () => ({
        url: "https://bank.example/login",
        scripts: [],
        inlineScripts: [],
        widgets: [{ provider: "recaptcha-v2", siteKey }],
        hasResponseField: true,
        grecaptcha: true,
        enterprise: false,
      }),
    } as unknown as Page;
    const run = new CaptchaRun(page, {
      bank: "test",
      signal: new AbortController().signal,
    });
    await assert.rejects(
      run.solveIfPresent(),
      (error: unknown) =>
        error instanceof CaptchaError && error.reason === "config",
    );
  } finally {
    if (previousEnabled === undefined) delete process.env.CAPTCHA_ENABLED;
    else process.env.CAPTCHA_ENABLED = previousEnabled;
    if (previousKey === undefined) delete process.env.CAPTCHA_API_KEY;
    else process.env.CAPTCHA_API_KEY = previousKey;
  }
});

test("solver failures become blocked reader errors", () => {
  assert.throws(
    () => captchaBlocked(new CaptchaError("timeout", "timed out")),
    (error: unknown) =>
      error instanceof ConnectionError &&
      error.reason === "blocked" &&
      error.message === "timed out",
  );
});

test("a non-CAPTCHA error is not relabelled", () => {
  assert.throws(
    () => captchaBlocked(new Error("network")),
    (error: unknown) => error instanceof Error && error.message === "network",
  );
});

test("the detector accepts a v3 site key from a bank login page", () => {
  const challenge = detectCaptcha({
    url: "https://www.tangerine.ca/app/#/login/login-id",
    scripts: [
      "https://www.google.com/recaptcha/api.js?render=" + siteKey,
    ],
    inlineScripts: [],
    widgets: [],
    hasResponseField: false,
    grecaptcha: true,
    enterprise: false,
  });
  assert.equal(challenge?.provider, "recaptcha-v3");
  assert.equal(challenge?.websiteKey, siteKey);
});
