// One sync's lifecycle: start, ask for an MFA method or code, step and code timeouts, cancel.
import { randomUUID } from "node:crypto";
import {
  initialStatus,
  type Command,
  type PhaseState,
  type Status,
} from "../shared/connection-status.ts";
import { ConnectionError } from "../banks/connection-errors.ts";
import type { BankId } from "../shared/banks.ts";

// What a bank's sync uses to report progress and ask the owner for MFA choices and codes.
export interface ReaderFlow {
  signal: AbortSignal;
  progress(text: string): void;
  choose(methods: string[], message?: string): Promise<string>;
  code(method: string, error?: string): Promise<string>;
  connected(): void;
}

const STEP_TIMEOUT_MS = 90_000;
const CHALLENGE_TIMEOUT_MS = 300_000;

type Mode = "write" | "preview" | void;
type Run = (flow: ReaderFlow) => Promise<Mode>;
type Change = Partial<
  Pick<
    Status,
    | "attempt"
    | "source"
    | "message"
    | "connected"
    | "attention"
    | "preview"
    | "problem"
    | "retryAt"
  >
> &
  PhaseState;

export class Attempt {
  state: Status;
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
    if (["working", "choose", "code", "fetching"].includes(this.state.phase)) {
      this.update({
        phase: "failed",
        attention: true,
        message:
          "Bank Import restarted. Check the connection before starting again.",
      });
    }
  }

  private update(change: Change) {
    // Copy shared fields by name so a phase's options or method never carry over.
    const {
      bank,
      attempt,
      revision,
      source,
      message,
      connected,
      attention,
      preview,
      problem,
      retryAt,
    } = this.state;
    this.state = {
      bank,
      attempt,
      source,
      message,
      connected,
      attention,
      preview,
      problem,
      retryAt,
      ...change,
      revision: revision + 1,
    };
    this.publish(this.state);
  }

  start(source: "owner" | "schedule") {
    if (this.task || (this.state.retryAt ?? 0) > Date.now()) return;
    if (source === "schedule" && this.state.attention) return;
    const controller = new AbortController();
    this.controller = controller;
    this.update({
      source,
      preview: undefined,
      attempt: randomUUID(),
      phase: "working",
      message: "Opening your connection",
      connected: false,
      attention: false,
      problem: undefined,
      retryAt: undefined,
    });
    this.setTimeout(controller, STEP_TIMEOUT_MS);
    const flow = this.createFlow(controller);
    // The executor runs run() synchronously and turns a synchronous throw into a rejection.
    this.task = new Promise<Mode>((resolve) => resolve(this.run(flow)))
      .then((mode) => {
        controller.signal.throwIfAborted();
        this.finish(mode);
      })
      .catch((error: unknown) => {
        this.fail(controller.signal.aborted ? controller.signal.reason : error);
      })
      .finally(() => {
        clearTimeout(this.timer);
        this.answer = undefined;
        this.controller = undefined;
        this.task = undefined;
      });
  }

  private setTimeout(
    controller: AbortController,
    ms: number,
    waitingForOwner = false,
  ) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      controller.abort(
        waitingForOwner
          ? new ConnectionError("expired", "The session timed out.")
          : new ConnectionError(
              "unavailable",
              "The bank took too long to respond.",
            ),
      );
    }, ms);
  }

  private createFlow(controller: AbortController): ReaderFlow {
    const { signal } = controller;
    const step = () => {
      signal.throwIfAborted();
      this.setTimeout(controller, STEP_TIMEOUT_MS);
    };
    return {
      signal,
      progress: (text) => {
        step();
        this.update({
          phase: this.state.phase === "fetching" ? "fetching" : "working",
          message: text,
        });
      },
      choose: (methods, message) =>
        this.ask(controller, {
          phase: "choose",
          message: message ?? "How would you like to get your code?",
          options: methods,
        }),
      code: (method, error) =>
        this.ask(controller, {
          phase: "code",
          message: error ?? "Enter your verification code.",
          method,
        }),
      connected: () => {
        step();
        this.update({
          connected: true,
          phase: "fetching",
          attention: false,
          message: "Fetching your accounts",
        });
      },
    };
  }

  private ask(controller: AbortController, change: Change) {
    const { signal } = controller;
    signal.throwIfAborted();
    this.setTimeout(controller, CHALLENGE_TIMEOUT_MS, true);
    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      this.answer = (value) => {
        signal.removeEventListener("abort", abort);
        this.setTimeout(controller, STEP_TIMEOUT_MS);
        this.update({
          phase: "working",
          message: "Waiting for the bank",
          attention: true,
        });
        resolve(value);
      };
      this.update({ ...change, attention: true });
    });
  }

  private finish(mode: Mode) {
    this.update({
      phase: "done",
      connected: true,
      attention: false,
      preview: mode === "preview",
      message:
        mode === "preview"
          ? "Your accounts were checked. No changes were made in YNAB."
          : "Import complete",
    });
  }

  private fail(reason: unknown) {
    if (reason === "canceled") {
      this.update({ phase: "canceled", attention: true, message: "Canceled" });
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
    this.update({
      phase: failure.reason === "expired" ? "expired" : "failed",
      problem: failure.reason,
      message: failure.message,
      attention:
        this.state.attention ||
        ["blocked", "credentials"].includes(failure.reason),
      retryAt: failure.retryAt,
    });
  }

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
    if (this.state.phase === "choose")
      return this.state.options.includes(value);
    if (this.state.phase === "code") return /^[a-zA-Z0-9]{1,16}$/.test(value);
    return false;
  }

  async close() {
    this.controller?.abort(
      new ConnectionError("unavailable", "Bank Import restarted."),
    );
    await this.task;
  }
}
