// Tests for captcha detection and solving (removed in Phase 2).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import {
  CaptchaClient,
  CaptchaError,
  captchaConfig,
  redactSecrets,
  taskForChallenge,
  type CaptchaTask,
} from "../../src/captcha/client.ts";
import {
  detectCaptcha,
  readPageFacts,
  type PageFacts,
} from "../../src/captcha/detect.ts";
import { rewriteBody, rewriteHeaders } from "../../src/captcha/inject.ts";

const siteKey = "6L" + "a".repeat(38);
const pageUrl = "https://bank.example/login";

function facts(overrides: Partial<PageFacts> = {}): PageFacts {
  return {
    url: pageUrl,
    scripts: [],
    inlineScripts: [],
    widgets: [],
    hasResponseField: false,
    grecaptcha: false,
    enterprise: false,
    ...overrides,
  };
}

test("detects a visible reCAPTCHA v2 widget", () => {
  const challenge = detectCaptcha(
    facts({ widgets: [{ provider: "recaptcha-v2", siteKey }] }),
  );
  assert.equal(challenge?.provider, "recaptcha-v2");
  assert.equal(challenge?.websiteKey, siteKey);
});

test("detects an invisible v2 widget", () => {
  const challenge = detectCaptcha(
    facts({
      widgets: [
        { provider: "recaptcha-v2", siteKey, size: "invisible", callback: "done" },
      ],
    }),
  );
  assert.equal(challenge?.provider, "recaptcha-v2");
  assert.equal(challenge?.isInvisible, true);
  assert.equal(challenge?.callback, "done");
});

test("detects reCAPTCHA v3 from the render script", () => {
  const challenge = detectCaptcha(
    facts({
      scripts: [
        "https://www.google.com/recaptcha/api.js?render=" + siteKey,
      ],
      inlineScripts: [
        `grecaptcha.execute("${siteKey}", { action: "signin" })`,
      ],
      grecaptcha: true,
    }),
  );
  assert.equal(challenge?.provider, "recaptcha-v3");
  assert.equal(challenge?.action, "signin");
  assert.equal(challenge?.minScore, 0.9);
});

test("falls back to page content when the page disables eval", async () => {
  const page = {
    evaluate: async () => {
      throw new Error("eval is disabled");
    },
    content: async () =>
      `<script src="https://www.google.com/recaptcha/api.js?render=${siteKey}"></script>` +
      `<script>grecaptcha.execute("${siteKey}", { action: "signin" })</script>`,
    url: () => pageUrl,
    locator: () => ({ count: async () => 0 }),
  } as unknown as import("playwright").Page;
  const challenge = detectCaptcha(await readPageFacts(page));
  assert.equal(challenge?.provider, "recaptcha-v3");
  assert.equal(challenge?.action, "signin");
});

test("detects reCAPTCHA Enterprise v3 from the enterprise render script", () => {
  const challenge = detectCaptcha(
    facts({
      scripts: [
        "https://www.google.com/recaptcha/enterprise.js?render=" + siteKey,
      ],
      enterprise: true,
    }),
  );
  assert.equal(challenge?.provider, "recaptcha-enterprise");
  assert.equal(challenge?.action, "login");
});

test("detects Enterprise v2 from a widget and the enterprise script", () => {
  const challenge = detectCaptcha(
    facts({
      scripts: ["https://www.google.com/recaptcha/enterprise.js"],
      widgets: [
        { provider: "recaptcha-v2", siteKey, dataS: "payload" },
      ],
      enterprise: true,
    }),
  );
  assert.equal(challenge?.provider, "recaptcha-enterprise");
  assert.equal(challenge?.enterprisePayload?.s, "payload");
});

test("leaves an Akamai-only page without a CAPTCHA challenge", () => {
  assert.equal(
    detectCaptcha(
      facts({
        scripts: ["https://bank.example/akamai/sensor.js"],
        hasResponseField: false,
      }),
    ),
    null,
  );
});

test("builds the documented proxyless task types", () => {
  assert.equal(
    taskForChallenge(
      { provider: "recaptcha-v2", websiteKey: siteKey },
      pageUrl,
    ).type,
    "RecaptchaV2TaskProxyless",
  );
  const v3 = taskForChallenge(
    {
      provider: "recaptcha-v3",
      websiteKey: siteKey,
      action: "signin",
      minScore: 0.9,
    },
    pageUrl,
  );
  assert.equal(v3.type, "RecaptchaV3TaskProxyless");
  assert.equal(v3.pageAction, "signin");
  assert.equal(v3.minScore, 0.9);
  assert.equal(
    taskForChallenge(
      { provider: "recaptcha-enterprise", websiteKey: siteKey },
      pageUrl,
    ).type,
    "RecaptchaV2EnterpriseTaskProxyless",
  );
  assert.equal(
    taskForChallenge(
      {
        provider: "recaptcha-enterprise",
        websiteKey: siteKey,
        action: "login",
        minScore: 0.9,
      },
      pageUrl,
    ).type,
    "RecaptchaV3EnterpriseTaskProxyless",
  );
});

test("rewrites JSON and form token fields", () => {
  assert.equal(
    rewriteBody(
      JSON.stringify({ Captcha: null, other: 1 }),
      "application/json",
      "TOKEN",
      ["Captcha"],
    ),
    JSON.stringify({ Captcha: "TOKEN", other: 1 }),
  );
  assert.equal(
    rewriteBody(
      JSON.stringify({ nested: { recaptchaToken: "old" } }),
      "application/json",
      "TOKEN",
    ),
    JSON.stringify({ nested: { recaptchaToken: "TOKEN" } }),
  );
  assert.equal(
    rewriteBody(
      "request_type=login&recaptchaToken=old",
      "application/x-www-form-urlencoded",
      "TOKEN",
    ),
    "request_type=login&recaptchaToken=TOKEN",
  );
});

test("leaves bodies without a token field alone", () => {
  assert.equal(
    rewriteBody('{"channel":201}', "application/json", "TOKEN"),
    null,
  );
});

test("rewrites a token header and removes the old content length", () => {
  const headers = rewriteHeaders(
    { "x-recaptcha-token": "old", "content-length": "99" },
    "TOKEN",
  );
  assert.equal(headers?.["x-recaptcha-token"], "TOKEN");
  assert.equal(headers?.["content-length"], undefined);
});

test("reads CAPTCHA configuration with safe defaults", () => {
  assert.deepEqual(captchaConfig({}), {
    enabled: false,
    apiKey: undefined,
    maxSolves: 2,
    timeoutMs: 75_000,
    minBalanceUsd: 0.1,
    baseUrl: "https://api.2captcha.com",
  });
  const enabled = captchaConfig({
    CAPTCHA_ENABLED: "true",
    CAPTCHA_API_KEY: "key",
  });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.apiKey, "key");
});

test("redacts API keys and tokens from diagnostic text", () => {
  const text = redactSecrets(
    '{"recaptchaToken":"abc","Captcha":"abc"} key=abc',
    ["abc"],
  );
  assert.equal(text.includes("abc"), false);
});

async function serve(
  t: TestContext,
  respond: (request: { path: string; count: number }) => unknown,
) {
  const counts = new Map<string, number>();
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    const count = (counts.get(path) ?? 0) + 1;
    counts.set(path, count);
    for await (const _chunk of request) {
      // Drain the body so the client can finish its request.
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(respond({ path, count })));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", resolve),
  );
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

const task: CaptchaTask = {
  type: "RecaptchaV2TaskProxyless",
  websiteURL: pageUrl,
  websiteKey: siteKey,
};

test("polls a task until the token is ready", async (t) => {
  const baseUrl = await serve(t, ({ path, count }) => {
    if (path === "/createTask") return { errorId: 0, taskId: 42 };
    if (path === "/getTaskResult") {
      return count < 2
        ? { errorId: 0, status: "processing" }
        : {
            errorId: 0,
            status: "ready",
            solution: { gRecaptchaResponse: "TOKEN" },
          };
    }
    return { errorId: 1, errorCode: "ERROR_NO_SUCH_METHOD" };
  });
  const client = new CaptchaClient({
    apiKey: "key",
    baseUrl,
    pollIntervalMs: 1,
  });
  const result = await client.solve(task, {
    signal: new AbortController().signal,
    timeoutMs: 1_000,
  });
  assert.deepEqual(result, { token: "TOKEN", taskId: "42" });
});

test("maps balance, key and unsolvable failures", async (t) => {
  const codes = [
    ["ERROR_ZERO_BALANCE", "balance"],
    ["ERROR_KEY_DOES_NOT_EXIST", "config"],
    ["ERROR_CAPTCHA_UNSOLVABLE", "unsolvable"],
  ] as const;
  for (const [code, reason] of codes) {
    const baseUrl = await serve(t, () => ({
      errorId: 1,
      errorCode: code,
      errorDescription: code,
    }));
    const client = new CaptchaClient({
      apiKey: "key",
      baseUrl,
      pollIntervalMs: 1,
    });
    await assert.rejects(
      client.solve(task, {
        signal: new AbortController().signal,
        timeoutMs: 100,
      }),
      (error: unknown) => error instanceof CaptchaError && error.reason === reason,
    );
  }
});

test("times out instead of polling forever", async (t) => {
  const baseUrl = await serve(t, ({ path }) =>
    path === "/createTask"
      ? { errorId: 0, taskId: 42 }
      : { errorId: 0, status: "processing" },
  );
  const client = new CaptchaClient({
    apiKey: "key",
    baseUrl,
    pollIntervalMs: 1,
  });
  await assert.rejects(
    client.solve(task, {
      signal: new AbortController().signal,
      timeoutMs: 20,
    }),
    (error: unknown) => error instanceof CaptchaError && error.reason === "timeout",
  );
});

test("honours an aborted signal", async (t) => {
  const baseUrl = await serve(t, ({ path }) =>
    path === "/createTask"
      ? { errorId: 0, taskId: 42 }
      : { errorId: 0, status: "processing" },
  );
  const client = new CaptchaClient({
    apiKey: "key",
    baseUrl,
    pollIntervalMs: 50,
  });
  const stop = new AbortController();
  const result = client.solve(task, {
    signal: stop.signal,
    timeoutMs: 1_000,
  });
  setTimeout(() => stop.abort(), 5);
  await assert.rejects(result);
});

test("reads the account balance", async (t) => {
  const baseUrl = await serve(t, () => ({ errorId: 0, balance: "4.25" }));
  const client = new CaptchaClient({ apiKey: "key", baseUrl });
  assert.equal(await client.balance(new AbortController().signal), 4.25);
});
