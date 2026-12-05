// Replaces global fetch with scripted responses and records every request; nothing reaches the network.
//
// In a test:      const fake = installFakeFetch({ routes: [...] }); ... fake.restore();
// In a child:     node --import ./tests/helpers/fake-fetch.ts src/<service>.ts
//                 with FAKE_FETCH_SCENARIO=<scenario.json> and FAKE_FETCH_LOG=<requests.jsonl>.
//                 Each request is appended to the log as one JSON line; read it with readFetchLog().
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeResponse = {
  status?: number;
  headers?: Record<string, string>;
  /** Sent as written. */
  body?: string;
  /** Sent as JSON. */
  json?: unknown;
  delayMs?: number;
  /** Answers a YNAB "create transactions" POST, one new id per transaction sent. */
  respond?: "ynabCreateTransactions";
  /** With respond: "ynabCreateTransactions", these import IDs are reported as duplicates. */
  duplicateImportIds?: string[];
};

export type FakeRoute = {
  method?: string;
  /** Full URL. Without a "?" the query string of the request is ignored. */
  url: string;
  /** Used in order; the last one repeats. */
  responses: FakeResponse[];
};

export type Scenario = { routes: FakeRoute[] };

export type RecordedRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
  matched: boolean;
};

function sameUrl(route: FakeRoute, url: URL) {
  if (route.url.includes("?")) return route.url === url.href;
  return route.url === url.origin + url.pathname;
}

async function bodyText(input: RequestInfo | URL, init?: RequestInit) {
  const body = init?.body ?? (input instanceof Request ? await input.text() : undefined);
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  return await new Response(body).text();
}

function headerRecord(input: RequestInfo | URL, init?: RequestInit) {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  for (const [key, value] of new Headers(init?.headers)) headers.set(key, value);
  return Object.fromEntries(headers);
}

function wait(ms: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

let createdCount = 0;

function ynabCreated(requestBody: string | null, duplicates: string[]) {
  const sent = JSON.parse(requestBody ?? "{}") as {
    transaction?: { import_id?: string };
    transactions?: { import_id?: string }[];
  };
  const transactions = sent.transactions ?? (sent.transaction ? [sent.transaction] : []);
  const duplicate_import_ids: string[] = [];
  const transaction_ids: string[] = [];
  for (const transaction of transactions) {
    if (transaction.import_id && duplicates.includes(transaction.import_id)) {
      duplicate_import_ids.push(transaction.import_id);
    } else {
      transaction_ids.push("created-" + ++createdCount);
    }
  }
  return { data: { transaction_ids, duplicate_import_ids } };
}

export function installFakeFetch(
  scenario: Scenario,
  onRequest: (request: RecordedRequest) => void = () => {},
) {
  const original = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const used = new Map<FakeRoute, number>();

  async function fakeFetch(input: RequestInfo | URL, init?: RequestInit) {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const route = scenario.routes.find(
      (candidate) => (candidate.method ?? "GET").toUpperCase() === method && sameUrl(candidate, url),
    );
    const recorded: RecordedRequest = {
      method,
      url: url.href,
      headers: headerRecord(input, init),
      body: await bodyText(input, init),
      matched: route !== undefined,
    };
    requests.push(recorded);
    onRequest(recorded);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    if (!route) {
      console.error("fake fetch: no route for " + method + " " + url.href);
      throw new TypeError("fetch failed");
    }
    const index = used.get(route) ?? 0;
    used.set(route, index + 1);
    const reply = route.responses[Math.min(index, route.responses.length - 1)];
    if (!reply) throw new TypeError("fetch failed");
    if (reply.delayMs) await wait(reply.delayMs, signal);
    const status = reply.status ?? 200;
    const headers = new Headers(reply.headers);
    let body: string | null = reply.body ?? null;
    if (reply.respond === "ynabCreateTransactions") {
      body = JSON.stringify(ynabCreated(recorded.body, reply.duplicateImportIds ?? []));
    } else if (reply.json !== undefined) {
      body = JSON.stringify(reply.json);
    }
    if (body !== null && reply.body === undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return new Response(status === 204 ? null : body, { status, headers });
  }

  globalThis.fetch = fakeFetch as typeof fetch;
  return {
    requests,
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** Writes a scenario for a child process and returns the env vars that load it. */
export function scenarioEnv(dir: string, scenario: Scenario) {
  const scenarioPath = join(dir, "fetch-scenario.json");
  const logPath = join(dir, "fetch-log.jsonl");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  writeFileSync(logPath, "");
  return { FAKE_FETCH_SCENARIO: scenarioPath, FAKE_FETCH_LOG: logPath };
}

export function readFetchLog(path: string): RecordedRequest[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedRequest);
}

const scenarioPath = process.env.FAKE_FETCH_SCENARIO;
if (scenarioPath) {
  const logPath = process.env.FAKE_FETCH_LOG;
  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as Scenario;
  installFakeFetch(scenario, (request) => {
    if (logPath) appendFileSync(logPath, JSON.stringify(request) + "\n");
  });
}
