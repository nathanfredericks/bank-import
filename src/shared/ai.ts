// Asks an OpenAI-compatible model (OpenAI or OpenRouter) for a JSON answer that follows a schema.
import { z } from "zod";

export type Model = { key: string; name: string; baseUrl: string };

// Reads OPENAI_API_KEY, OPENAI_MODEL and OPENAI_BASE_URL. Without a key and model, AI is off.
export function modelFromEnv(env: NodeJS.ProcessEnv): Model | undefined {
  if (!env.OPENAI_API_KEY || !env.OPENAI_MODEL) return undefined;
  return {
    key: env.OPENAI_API_KEY,
    name: env.OPENAI_MODEL,
    baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
  };
}

// The model service replied with a non-2xx HTTP status.
export class ModelRequestFailed extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Model request failed: HTTP " + status);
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
      // Don't let the provider keep or train on what we send.
      ...(url.hostname === "openrouter.ai"
        ? { provider: { data_collection: "deny" } }
        : { store: false }),
    }),
  });
  if (!response.ok) throw new ModelRequestFailed(response.status);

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
