// Asks an OpenAI-compatible model (OpenAI or OpenRouter) for a JSON answer that follows a schema.
import { z } from "zod";

export const reasoningEfforts = ["minimal", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];

export type Model = {
  key: string;
  name: string;
  baseUrl: string;
  reasoningEffort: ReasoningEffort;
};

// Reads AI_API_KEY, AI_MODEL, AI_REASONING_EFFORT and AI_BASE_URL. Without a key, AI is off.
// The defaults send requests to OpenRouter's google/gemini-3.8-flash with medium reasoning.
export function modelFromEnv(env: NodeJS.ProcessEnv): Model | undefined {
  if (!env.AI_API_KEY) return undefined;
  return {
    key: env.AI_API_KEY,
    name: env.AI_MODEL || "google/gemini-3.8-flash",
    baseUrl: env.AI_BASE_URL || "https://openrouter.ai/api/v1",
    reasoningEffort: z
      .enum(reasoningEfforts, { error: "AI_REASONING_EFFORT must be minimal, low, medium or high" })
      .parse(env.AI_REASONING_EFFORT || "medium"),
  };
}

// The model service replied with a non-2xx HTTP status.
export class ModelRequestFailed extends Error {
  readonly status: number;
  constructor(status: number, detail?: string) {
    super("Model request failed: HTTP " + status + (detail ? ": " + detail : ""));
    this.status = status;
  }
}

// The model answered, but not with usable JSON. Retrying the same input won't help.
export class BadModelAnswer extends Error {}

const responsesReply = z.object({
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .optional(),
    }),
  ),
});

// Sends one request to the Responses API with a strict JSON schema and returns the
// parsed answer. Network errors and timeouts throw a plain Error, non-2xx replies ModelRequestFailed;
// an answer that doesn't match `answer` throws BadModelAnswer.
export async function askModel<T>(
  model: Model,
  request: {
    name: string; // schema name sent to the model
    instructions: string;
    input: string;
    jsonSchema: Record<string, unknown>;
    answer: z.ZodType<T>;
    timeoutMs?: number;
  },
): Promise<T> {
  const url = new URL(model.baseUrl.replace(/\/$/, "") + "/responses");
  if (url.protocol !== "https:") throw new Error("Model URL must use HTTPS");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(request.timeoutMs ?? 30_000),
    headers: {
      Authorization: "Bearer " + model.key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: model.name,
      instructions: request.instructions,
      input: request.input,
      text: {
        format: {
          type: "json_schema",
          name: request.name,
          strict: true,
          schema: request.jsonSchema,
        },
      },
      reasoning: { effort: model.reasoningEffort },
      // Don't let the provider keep or train on what we send. On OpenRouter, only route to
      // providers that support every parameter, don't collect data and retain nothing (ZDR).
      ...(url.hostname === "openrouter.ai"
        ? { provider: { require_parameters: true, data_collection: "deny", zdr: true } }
        : { store: false }),
    }),
  });
  if (!response.ok) {
    let detail: string | undefined;
    try {
      const body = (await response.json()) as { error?: { message?: unknown } };
      if (typeof body?.error?.message === "string" && body.error.message.trim()) {
        detail = body.error.message.trim().slice(0, 300);
      }
    } catch {
      // ignore non-JSON error bodies
    }
    throw new ModelRequestFailed(response.status, detail);
  }

  const reply = responsesReply.safeParse(await response.json());
  if (!reply.success) throw new BadModelAnswer("Unexpected model reply");
  const parts = reply.data.output
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? []);
  const text = parts.length === 1 && parts[0]?.type === "output_text" ? parts[0].text : undefined;
  if (!text) throw new BadModelAnswer("Model reply has no single text answer");

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new BadModelAnswer("Model answer is not JSON");
  }
  const answer = request.answer.safeParse(json);
  if (!answer.success) throw new BadModelAnswer("Model answer does not match the schema");
  return answer.data;
}
