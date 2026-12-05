// Unix socket paths, starting a socket server, and posting JSON to another service.
import { once } from "node:events";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { request, type Server } from "node:http";
import { dirname } from "node:path";
import { text } from "node:stream/consumers";

// Tests point this at a temporary folder.
const SOCKET_ROOT = process.env.BANK_IMPORT_RUN_DIR ?? "/run/bank-import";
export const PURCHASE_STATUS_DIR = SOCKET_ROOT + "/mail-status";
export const PURCHASE_STATUS_FILE = "purchase-status.json";

export function socket(role: string) {
  return `${SOCKET_ROOT}/${role}/service.sock`;
}

export async function listenOnSocket(server: Server, path: string) {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o600);
}

// Posts JSON to another service and returns its JSON reply, or undefined when it replies 204.
// Any other status rejects. `signal` lets the caller cancel; `timeoutMs` defaults to 120 s.
export function postJson<T>(
  path: string,
  route: string,
  body: unknown,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  return new Promise<T | undefined>((resolve, reject) => {
    const clientRequest = request(
      {
        socketPath: path,
        path: route,
        method: "POST",
        headers: { "content-type": "application/json" },
        signal,
      },
      (response) => {
        text(response).then((reply) => {
          if (response.statusCode === 204) resolve(undefined);
          else if (response.statusCode === 200) resolve(JSON.parse(reply) as T);
          else reject(new Error(`${route} failed: HTTP ${response.statusCode}`));
        }, reject);
      },
    );
    clientRequest.on("error", reject);
    clientRequest.end(JSON.stringify(body));
  });
}

// Old form of postJson; removed once every caller has switched.
export function postLocal(path: string, route: string, data: unknown) {
  return new Promise<"write" | "preview">((resolve, reject) => {
    const clientRequest = request(
      {
        socketPath: path,
        path: route,
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(120_000),
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          if (response.statusCode !== 204) {
            reject(new Error("Local operation was not confirmed."));
          } else if (response.headers["x-import-mode"] === "preview") {
            resolve("preview");
          } else {
            resolve("write");
          }
        });
        response.on("error", reject);
      },
    );
    clientRequest.on("error", reject);
    clientRequest.end(JSON.stringify(data));
  });
}
