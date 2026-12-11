// Tests for the AI settings and the request body sent to OpenRouter or OpenAI.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { askModel, modelFromEnv, type Model } from "../../src/shared/ai.ts";

// Sends one request through a mocked fetch and returns the URL and parsed body.
async function sentBody(t: TestContext, model: Model) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    sent.push({ url: String(input), body: JSON.parse(String(init.body)) });
    return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: '{"ok":true}' }] }] });
  });
  const answer = await askModel(model, {
    name: "check",
    instructions: "Say ok.",
    input: "hello",
    jsonSchema: { type: "object" },
    answer: z.object({ ok: z.boolean() }),
  });
  assert.deepEqual(answer, { ok: true });
  assert.equal(sent.length, 1);
  return sent[0]!;
}

test("without AI_API_KEY, AI is off", () => {
  assert.equal(modelFromEnv({ AI_MODEL: "some-model" }), undefined);
});

test("missing settings get the OpenRouter defaults", () => {
  assert.deepEqual(modelFromEnv({ AI_API_KEY: "key" }), {
    key: "key",
    name: "google/gemini-3.8-flash",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoningEffort: "medium",
  });
});

test("set settings are used", () => {
  assert.deepEqual(
    modelFromEnv({
      AI_API_KEY: "key",
      AI_MODEL: "gpt-5-mini",
      AI_REASONING_EFFORT: "low",
      AI_BASE_URL: "https://api.openai.com/v1",
    }),
    { key: "key", name: "gpt-5-mini", baseUrl: "https://api.openai.com/v1", reasoningEffort: "low" },
  );
});

test("an unknown reasoning effort is rejected", () => {
  assert.throws(
    () => modelFromEnv({ AI_API_KEY: "key", AI_REASONING_EFFORT: "extreme" }),
    /AI_REASONING_EFFORT must be minimal, low, medium or high/,
  );
});

test("OpenRouter requests ask for parameter support, no data collection, ZDR and the reasoning effort", async (t) => {
  const { url, body } = await sentBody(t, modelFromEnv({ AI_API_KEY: "key" })!);
  assert.equal(url, "https://openrouter.ai/api/v1/responses");
  assert.equal(body.model, "google/gemini-3.8-flash");
  assert.deepEqual(body.provider, { require_parameters: true, data_collection: "deny", zdr: true });
  assert.deepEqual(body.reasoning, { effort: "medium" });
  assert.equal(body.store, undefined);
});

test("OpenAI requests set store: false and send no provider object", async (t) => {
  const model = modelFromEnv({
    AI_API_KEY: "key",
    AI_MODEL: "gpt-5-mini",
    AI_REASONING_EFFORT: "high",
    AI_BASE_URL: "https://api.openai.com/v1",
  })!;
  const { url, body } = await sentBody(t, model);
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.equal(body.store, false);
  assert.equal(body.provider, undefined);
  assert.deepEqual(body.reasoning, { effort: "high" });
});

test("non-2xx responses include the provider error message", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: "No endpoints found matching your data policy" } }, { status: 404 }),
  );
  await assert.rejects(
    () =>
      askModel(modelFromEnv({ AI_API_KEY: "key" })!, {
        name: "check",
        instructions: "Say ok.",
        input: "hello",
        jsonSchema: { type: "object" },
        answer: z.object({ ok: z.boolean() }),
      }),
    /Model request failed: HTTP 404: No endpoints found matching your data policy/,
  );
});
