// Starts a service as a child process with a fake fetch and a temporary socket folder, and talks to it
// over its unix sockets the way the other services do.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { WebSocket } from "ws";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fakeFetch = fileURLToPath(new URL("./fake-fetch.ts", import.meta.url));

/** A temporary folder with a short path: unix socket paths are limited to about 100 bytes. */
export function shortTempDir(t: TestContext) {
  const base = existsSync("/tmp") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(base, "bi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type Service = {
  child: ChildProcess;
  output: () => string;
  stop: () => Promise<void>;
};

/** Runs `node --import fake-fetch.ts <script>` with only the given env (plus PATH). */
export function startService(t: TestContext, script: string, env: Record<string, string>): Service {
  const child = spawn(process.execPath, ["--import", fakeFetch, script], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH ?? "", TZ: "UTC", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
  };
  t.after(stop);
  return { child, output: () => output, stop };
}

/** Waits until every path exists, failing early if the service exits. */
export async function waitForFiles(service: Service, paths: string[], timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((path) => existsSync(path))) {
    if (service.child.exitCode !== null) {
      throw new Error("Service exited early:\n" + service.output());
    }
    if (Date.now() > deadline) {
      throw new Error("Service did not start in time:\n" + service.output());
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export type Reply = { status: number; headers: IncomingMessage["headers"]; body: string };

/** Sends one HTTP request over a unix socket. */
export function socketRequest(
  socketPath: string,
  options: { method?: string; path: string; body?: string },
) {
  return new Promise<Reply>((resolve, reject) => {
    const outgoing = request(
      {
        socketPath,
        path: options.path,
        method: options.method ?? "POST",
        headers: { "content-type": "application/json" },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
        );
        response.on("error", reject);
      },
    );
    outgoing.on("error", reject);
    outgoing.end(options.body);
  });
}

/** A stand-in service on a unix socket; `handle` decides each reply. */
export async function fakeSocketServer(
  t: TestContext,
  socketPath: string,
  handle: (req: IncomingMessage, body: string, res: ServerResponse) => void,
) {
  mkdirSync(dirname(socketPath), { recursive: true });
  rmSync(socketPath, { force: true });
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    handle(req, body, res);
  });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(() => server.close());
  return server;
}

/** Collects JSON messages from a WebSocket and waits for ones that match. */
export class MessageFeed<T = Record<string, unknown>> {
  readonly messages: T[] = [];
  readonly ws: WebSocket;
  private waiters: (() => void)[] = [];
  closeCode?: number;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => {
      this.messages.push(JSON.parse(raw.toString()) as T);
      this.wake();
    });
    this.ws.on("close", (code) => {
      this.closeCode = code;
      this.wake();
    });
  }

  private wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  async opened() {
    if (this.ws.readyState !== WebSocket.OPEN) await once(this.ws, "open");
  }

  /** The first message at or after `from` that matches. */
  async next(match: (message: T) => boolean, from = 0, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.slice(from).find(match);
      if (found) return found;
      if (this.closeCode !== undefined) throw new Error("WebSocket closed " + this.closeCode);
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error("No matching message; got " + JSON.stringify(this.messages.slice(from)));
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async closed(timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    while (this.closeCode === undefined) {
      if (Date.now() > deadline) throw new Error("WebSocket did not close");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deadline - Date.now());
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.closeCode;
  }

  send(message: unknown) {
    this.ws.send(JSON.stringify(message));
  }

  close() {
    this.ws.terminate();
  }
}
