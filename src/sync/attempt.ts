// One sync's lifecycle: start, ask for an MFA method or code, timeouts, cancel.
import { randomUUID } from "node:crypto";
import {
  codePattern,
  codeStreakLimit,
  initialStatus,
  type Command,
  type PhaseState,
  type Status,
} from "../shared/connection-status.ts";
import { ConnectionError } from "../banks/connection-errors.ts";
import { bankLabels, type BankId } from "../shared/banks.ts";
import {
  codePrompt,
  failures,
  fillBank,
  outcomes,
  progressSteps,
  prompts,
  type ProgressStep,
} from "../shared/messages.ts";
import type { ImportReply } from "../shared/sync-result.ts";

// What a bank's sync uses to report progress and ask the owner for MFA choices and codes.
export interface BankFlow {
  signal: AbortSignal;
  progress(step: ProgressStep): void;
  choose(methods: string[], message?: string): Promise<string>;
  code(method: string, error?: string, digits?: number): Promise<string>;
  connected(): void;
}

// What the sync server adds after the bank is read: the hand-off to YNAB import.
export interface SyncFlow extends BankFlow {
  importing(): void;
}

export const IMPORT_TIMEOUT_MS = 600_000;
// Long enough for OpenBot to finish with a person using its browser (up to 15 minutes)
// and for one other bank's sync (BROWSER_HOLD_MS, 15 minutes).
export const SEAT_TIMEOUT_MS = 1_800_000;
export const CHECK_YNAB = failures.checkYnab;

// How long a sync may wait for each party, and what it fails with when the wait runs out.
const limits = {
  bank: {
    ms: 90_000,
    error: () =>
      new ConnectionError("unavailable", failures.bankTimedOut),
  },
  seat: {
    ms: SEAT_TIMEOUT_MS,
    error: () =>
      new ConnectionError("unavailable", failures.browserBusy),
  },
  owner: {
    ms: 300_000,
    error: () => new ConnectionError("expired", failures.ownerTimedOut),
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
  // Whether the current sync has asked the owner for a code or a code method.
  private askedForCode = false;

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
          message: failures.restarted,
        },
      );
    }
  }

  // Sets the phase (dropping the old phase's options or method), applies the change and publishes.
  private update(phase: PhaseState, change: Change = {}) {
    if (change.message !== undefined) {
      change = { ...change, message: fillBank(change.message, bankLabels[this.shared.bank]) };
    }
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
    // While the bank waits for the owner, or keeps asking for codes, only the owner starts it.
    if (
      source === "schedule" &&
      (this.state.attention || this.state.manualStart)
    ) {
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.askedForCode = false;
    this.update(
      { phase: "working" },
      {
        source,
        preview: undefined,
        attempt: randomUUID(),
        message: progressSteps.starting,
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
      progress: (key) => {
        step(key === "waitingForBrowser" ? "seat" : "bank");
        this.update(progressPhase(), { message: progressSteps[key] });
      },
      choose: (methods, message) =>
        this.ask(
          controller,
          { phase: "choose", options: methods },
          message ?? prompts.chooseMethod,
        ),
      code: (method, error, digits) =>
        this.ask(
          controller,
          { phase: "code", method, digits },
          error ?? codePrompt(method, digits),
        ),
      connected: () => {
        step();
        this.update(
          { phase: "fetching" },
          {
            connected: true,
            attention: false,
            message: progressSteps.readingAccounts,
          },
        );
      },
      importing: () => {
        step("ynab");
        this.update(progressPhase(), {
          message: progressSteps.checkingWithYnab,
        });
      },
    };
  }

  private ask(controller: AbortController, phase: PhaseState, message: string) {
    const { signal } = controller;
    signal.throwIfAborted();
    this.wait(controller, "owner");
    this.askedForCode = true;
    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      this.answer = (value) => {
        signal.removeEventListener("abort", abort);
        this.wait(controller, "bank");
        this.update(
          { phase: "working" },
          {
            message:
              phase.phase === "code"
                ? progressSteps.checkingCode
                : progressSteps.waitingForBank,
            attention: true,
          },
        );
        resolve(value);
      };
      this.update(phase, { message, attention: true });
    });
  }

  private finish(preview: boolean) {
    // A finished sync that needed a code adds to the streak; one that didn't ends it,
    // and a bank that no longer asks goes back to its schedule.
    const codeStreak = this.askedForCode ? (this.state.codeStreak ?? 0) + 1 : 0;
    const manualStart = codeStreak >= codeStreakLimit;
    const done = preview ? outcomes.previewed : outcomes.imported;
    this.update(
      { phase: "done" },
      {
        connected: true,
        attention: false,
        preview,
        codeStreak,
        manualStart: manualStart || undefined,
        failStreak: 0,
        lastSyncedAt: Date.now(),
        message:
          manualStart && !this.state.manualStart
            ? done + outcomes.manualStart(codeStreak)
            : done,
      },
    );
  }

  private fail(reason: unknown) {
    if (reason === "canceled") {
      this.update(
        { phase: "canceled" },
        { attention: true, message: outcomes.canceled },
      );
      return;
    }
    const failure =
      reason instanceof ConnectionError
        ? reason
        : new ConnectionError(
            "unavailable",
            this.state.connected
              ? failures.stoppedAfterSignIn
              : failures.stoppedBeforeSignIn,
          );
    console.error(
      JSON.stringify({
        event: "reader_failed",
        bank: this.state.bank,
        reason: failure.reason,
        message: failure.message,
        detail: failure.detail,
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
        // Only scheduled syncs count: the owner sees their own failures on the page.
        failStreak:
          this.state.source === "schedule"
            ? (this.state.failStreak ?? 0) + 1
            : this.state.failStreak,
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
      new ConnectionError("unavailable", failures.restarted),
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
