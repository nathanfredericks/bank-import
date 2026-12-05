// Unix socket paths, starting a socket server, and posting JSON to another service.
import { once } from "node:events";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { request, type Server } from "node:http";
import { dirname } from "node:path";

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
