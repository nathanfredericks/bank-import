// One sync's lifecycle: start, ask for an MFA method or code, timeouts, cancel.
import { randomUUID } from "node:crypto";
import {
  codePattern,
  initialStatus,
  type Command,
  type PhaseState,
  type Status,
} from "../shared/connection-status.ts";
import { ConnectionError } from "../banks/connection-errors.ts";
import type { BankId } from "../shared/banks.ts";
import type { ImportReply } from "../shared/sync-result.ts";

// What a bank's sync uses to report progress and ask the owner for MFA choices and codes.
export interface ReaderFlow {
  signal: AbortSignal;
  progress(text: string): void;
  choose(methods: string[], message?: string): Promise<string>;
  code(method: string, error?: string): Promise<string>;
  connected(): void;
}

// What the sync server adds after the bank is read: the hand-off to YNAB import.
export interface SyncFlow extends ReaderFlow {
  importing(): void;
}

export const IMPORT_TIMEOUT_MS = 600_000;
export const CHECK_YNAB =
  "The bank connection worked. Check YNAB before trying this import again.";

// How long a sync may wait for each party, and what it fails with when the wait runs out.
const limits = {
  bank: {
    ms: 90_000,
    error: () =>
      new ConnectionError("unavailable", "The bank took too long to respond."),
  },
  owner: {
    ms: 300_000,
    error: () => new ConnectionError("expired", "The session timed out."),
  },
  ynab: {
    ms: IMPORT_TIMEOUT_MS,
    error: () => new ConnectionError("incomplete", CHECK_YNAB),
  },
};
type Waiting = keyof typeof limits;

// The fields every phase shares; the phase itself and its own fields (options, method) are kept apart.
type Shared = Omit<Status, "phase">;
type Change = Partial<Omit<Shared, "bank" | "revision">>;

type Run = (flow: SyncFlow) => Promise<ImportReply | void>;

export class Attempt {
  state: Status;
  private shared: Shared;
  private phase: PhaseState;
  private readonly run: Run;
  private readonly publish: (status: Status) => void;
  private controller?: AbortController;
  private answer?: (value: string) => void;
  private task?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(options: {
    bank: BankId;
    run: Run;
    publish: (status: Status) => void;
    saved?: Status;
  }) {
    this.run = options.run;
    this.publish = options.publish;
    this.state = options.saved ?? initialStatus(options.bank);
    ({ shared: this.shared, phase: this.phase } = split(this.state));
    if (["working", "choose", "code", "fetching"].includes(this.state.phase)) {
      this.update(
        { phase: "failed" },
        {
          attention: true,
          message:
            "Bank Import restarted. Check the connection before starting again.",
        },
      );
    }
  }

  // Sets the phase (dropping the old phase's options or method), applies the change and publishes.
  private update(phase: PhaseState, change: Change = {}) {
    this.shared = {
      ...this.shared,
      ...change,
      revision: this.shared.revision + 1,
    };
    this.phase = phase;
    this.state = { ...this.shared, ...phase };
    this.publish(this.state);
  }

  start(source: "owner" | "schedule") {
    if (this.task || (this.state.retryAt ?? 0) > Date.now()) return;
    if (source === "schedule" && this.state.attention) return;
    const controller = new AbortController();
    this.controller = controller;
    this.update(
      { phase: "working" },
      {
        source,
        preview: undefined,
        attempt: randomUUID(),
        message: "Opening your connection",
        connected: false,
        attention: false,
        problem: undefined,
        retryAt: undefined,
      },
    );
    this.wait(controller, "bank");
    const flow = this.createFlow(controller);
    const task = (async () => {
      try {
        const reply = await this.run(flow);
        controller.signal.throwIfAborted();
        this.finish(reply?.preview ?? false);
      } catch (error) {
        this.fail(controller.signal.aborted ? controller.signal.reason : error);
      }
    })();
    // finally() runs after this.task is set, even when run() throws straight away.
    this.task = task.finally(() => {
      clearTimeout(this.timer);
      this.answer = undefined;
      this.controller = undefined;
      this.task = undefined;
    });
  }

  // Restarts the timer for the party the sync is now waiting on.
  private wait(controller: AbortController, waiting: Waiting) {
    const limit = limits[waiting];
    clearTimeout(this.timer);
    this.timer = setTimeout(() => controller.abort(limit.error()), limit.ms);
  }

  private createFlow(controller: AbortController): SyncFlow {
    const { signal } = controller;
    const step = (waiting: Waiting = "bank") => {
      signal.throwIfAborted();
      this.wait(controller, waiting);
    };
    // Progress keeps the "fetching" phase once the bank has connected.
    const progressPhase = (): PhaseState => ({
      phase: this.phase.phase === "fetching" ? "fetching" : "working",
    });
    return {
      signal,
      progress: (text) => {
        step();
        this.update(progressPhase(), { message: text });
      },
      choose: (methods, message) =>
        this.ask(
          controller,
          { phase: "choose", options: methods },
          message ?? "How would you like to get your code?",
        ),
      code: (method, error) =>
        this.ask(
          controller,
          { phase: "code", method },
          error ?? "Enter your verification code.",
        ),
      connected: () => {
        step();
        this.update(
          { phase: "fetching" },
          {
            connected: true,
            attention: false,
            message: "Fetching your accounts",
          },
        );
      },
      importing: () => {
        step("ynab");
        this.update(progressPhase(), {
          message: "Checking the import with YNAB",
        });
      },
    };
  }

  private ask(controller: AbortController, phase: PhaseState, message: string) {
    const { signal } = controller;
    signal.throwIfAborted();
    this.wait(controller, "owner");
    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      this.answer = (value) => {
        signal.removeEventListener("abort", abort);
        this.wait(controller, "bank");
        this.update(
          { phase: "working" },
          { message: "Waiting for the bank", attention: true },
        );
        resolve(value);
      };
      this.update(phase, { message, attention: true });
    });
  }

  private finish(preview: boolean) {
    this.update(
      { phase: "done" },
      {
        connected: true,
        attention: false,
        preview,
        message: preview
          ? "Your accounts were checked. No changes were made in YNAB."
          : "Import complete",
      },
    );
  }

  private fail(reason: unknown) {
    if (reason === "canceled") {
      this.update(
        { phase: "canceled" },
        { attention: true, message: "Canceled" },
      );
      return;
    }
    const failure =
      reason instanceof ConnectionError
        ? reason
        : new ConnectionError(
            "unavailable",
            this.state.connected
              ? "Your connection worked, but the import didn’t finish."
              : "The bank connection didn’t finish.",
          );
    console.error(
      JSON.stringify({
        event: "reader_failed",
        bank: this.state.bank,
        reason: failure.reason,
        error: reason instanceof Error ? reason.name : typeof reason,
      }),
    );
    this.update(
      { phase: failure.reason === "expired" ? "expired" : "failed" },
      {
        problem: failure.reason,
        message: failure.message,
        attention:
          this.state.attention ||
          ["blocked", "credentials"].includes(failure.reason),
        retryAt: failure.retryAt,
      },
    );
  }

  // Commands must name the current sync and revision; anything older is ignored.
  command(command: Command) {
    if (
      command.attempt !== this.state.attempt ||
      command.revision !== this.state.revision
    ) {
      return;
    }
    if (command.type === "submit") {
      if (this.answer && this.acceptsAnswer(command.value)) {
        const answer = this.answer;
        this.answer = undefined;
        answer(command.value);
      }
    } else if (command.type === "start") {
      this.start("owner");
    } else if (!this.state.connected) {
      this.controller?.abort("canceled");
    }
  }

  private acceptsAnswer(value: string) {
    if (this.phase.phase === "choose") return this.phase.options.includes(value);
    if (this.phase.phase === "code") return codePattern.test(value);
    return false;
  }

  async close() {
    this.controller?.abort(
      new ConnectionError("unavailable", "Bank Import restarted."),
    );
    await this.task;
  }
}

// Splits a saved status into the shared fields and the phase with its own fields.
function split(status: Status): { shared: Shared; phase: PhaseState } {
  if (status.phase === "choose") {
    const { phase, options, ...shared } = status;
    return { shared, phase: { phase, options } };
  }
  if (status.phase === "code") {
    const { phase, method, ...shared } = status;
    return { shared, phase: { phase, method } };
  }
  const { phase, ...shared } = status;
  return { shared, phase: { phase } };
}
