// What the page shows for each connection, worked out from its status. No React here, so the
// live page and the preview share it.
import {
  bankIds,
  manualStartBanks,
  noStartButtonBanks,
  type BankId,
} from "../../../shared/banks";
import type { Command, Status } from "../../../shared/connection-status";

export type Statuses = Partial<Record<BankId, Status>>;
export type Pending = { bank: BankId; revision: number; type: Command["type"] };
export type Tone = "neutral" | "busy" | "attention" | "problem" | "good";

const busyPhases: readonly Status["phase"][] = ["working", "fetching"];
const askingPhases: readonly Status["phase"][] = ["code", "choose"];
const restingPhases: readonly Status["phase"][] = [
  "idle",
  "done",
  "failed",
  "expired",
  "canceled",
];

// Banks in manualStartBanks always import on the owner's start; any bank that asked for a
// code on too many finished syncs in a row joins them (manualStart).
export function startsManually(id: BankId, state: Status | undefined) {
  return manualStartBanks.includes(id) || state?.manualStart === true;
}

export function isBusy(state: Status | undefined) {
  return !!state && busyPhases.includes(state.phase);
}

export function isAsking(state: Status | undefined) {
  return !!state && askingPhases.includes(state.phase);
}

// A sync is running or waiting on the owner: the live view and Cancel apply.
export function isActive(state: Status | undefined) {
  return isBusy(state) || isAsking(state);
}

export function needsOwner(state: Status | undefined) {
  return isAsking(state) || state?.problem === "blocked" || state?.problem === "credentials";
}

// The owner may start this bank now (Import, Refresh, Reauthorize or Start again).
export function canStart(id: BankId, state: Status | undefined, now = Date.now()) {
  return (
    !!state &&
    !noStartButtonBanks.includes(id) &&
    restingPhases.includes(state.phase) &&
    (state.retryAt ?? 0) <= now
  );
}

export function startLabel(id: BankId, state: Status) {
  if (startsManually(id, state)) return "Import";
  if (state.phase === "idle") return "Reauthorize";
  if (state.phase === "done") return "Refresh";
  return "Start again";
}

// The one status line under a bank's name in the list.
export function rowStatus(
  id: BankId,
  state: Status | undefined,
  online: boolean,
): { text: string; tone: Tone } {
  if (!state) {
    return online
      ? { text: "Connection unavailable", tone: "problem" }
      : { text: "Reconnecting", tone: "neutral" };
  }
  switch (state.phase) {
    case "code":
      return { text: "Needs your code", tone: "attention" };
    case "choose":
      return { text: "Needs your choice", tone: "attention" };
    case "working":
    case "fetching":
      return { text: state.message || "Starting", tone: "busy" };
    case "failed":
      return { text: "Import paused", tone: "problem" };
    case "expired":
      return { text: "Session timed out", tone: "problem" };
    case "canceled":
      return { text: "Canceled", tone: "neutral" };
    case "done":
      return state.preview
        ? { text: "Preview complete", tone: "good" }
        : { text: "Up to date", tone: "good" };
    case "idle":
      return startsManually(id, state)
        ? { text: "Starts when you import", tone: "neutral" }
        : { text: "Not connected yet", tone: "neutral" };
  }
}

// The detail heading for the current phase.
export function heading(state: Status, opening: boolean) {
  if (opening) return "Starting";
  switch (state.phase) {
    case "choose":
      return "Choose how to get your code";
    case "code": {
      const method = state.method.toLowerCase();
      if (method.includes("email")) return "Check your email";
      if (method.includes("app")) return "Check the banking app";
      return "Check your phone";
    }
    case "working":
      return "Importing";
    case "fetching":
      return "Importing";
    case "done":
      return state.preview ? "Preview complete" : "Import complete";
    case "failed":
      return "Import paused";
    case "expired":
      return "Session timed out";
    case "canceled":
      return "Canceled";
    case "idle":
      return "Ready";
  }
}

// Banks the header's "Refresh all" starts: any that can start and isn't waiting on the owner.
export function refreshable(states: Statuses, now = Date.now()) {
  return bankIds.filter((id) => {
    const state = states[id];
    return canStart(id, state, now) && !needsOwner(state);
  });
}

// On a wide screen with no bank chosen, the detail shows the first bank that needs the owner,
// then the first one working.
export function defaultBank(states: Statuses): BankId | undefined {
  return (
    bankIds.find((id) => needsOwner(states[id])) ??
    bankIds.find((id) => isActive(states[id]))
  );
}

export function retryTime(state: Status | undefined) {
  if (!state?.retryAt || state.retryAt <= Date.now()) return undefined;
  return new Date(state.retryAt).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}
