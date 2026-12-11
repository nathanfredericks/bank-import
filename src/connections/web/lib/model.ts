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

// The owner may start this bank now (Sync now or Sync again).
export function canStart(id: BankId, state: Status | undefined, now = Date.now()) {
  return (
    !!state &&
    !noStartButtonBanks.includes(id) &&
    restingPhases.includes(state.phase) &&
    (state.retryAt ?? 0) <= now
  );
}

export function startLabel(state: Status) {
  return ["failed", "expired", "canceled"].includes(state.phase) ? "Sync again" : "Sync now";
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

function sameDay(a: Date, b: Date) {
  return a.toDateString() === b.toDateString();
}

// How long ago the last sync finished: "just now", "25 minutes ago", "2 hours ago", "yesterday",
// then the date ("Dec 8").
export function syncedAgo(state: Status | undefined, now = Date.now()) {
  if (!state?.lastSyncedAt) return undefined;
  const elapsed = Math.max(0, now - state.lastSyncedAt);
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return relative.format(-Math.floor(elapsed / MINUTE), "minute");
  if (elapsed < DAY) return relative.format(-Math.floor(elapsed / HOUR), "hour");
  const then = new Date(state.lastSyncedAt);
  if (sameDay(then, new Date(now - DAY))) return "yesterday";
  return then.toLocaleDateString([], { month: "short", day: "numeric" });
}

// When the last sync finished, for the detail: "today at 2:14 PM", "yesterday at 4:00 AM",
// "Dec 8 at 4:00 AM".
export function syncedAt(state: Status | undefined, now = Date.now()) {
  if (!state?.lastSyncedAt) return undefined;
  const then = new Date(state.lastSyncedAt);
  const time = then.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay(then, new Date(now))) return "today at " + time;
  if (sameDay(then, new Date(now - DAY))) return "yesterday at " + time;
  return then.toLocaleDateString([], { month: "short", day: "numeric" }) + " at " + time;
}

// The one status line under a bank's name in the list.
export function rowStatus(
  id: BankId,
  state: Status | undefined,
  online: boolean,
): { text: string; tone: Tone } {
  if (!state) {
    return online
      ? { text: "Not running", tone: "neutral" }
      : { text: "Reconnecting", tone: "neutral" };
  }
  switch (state.phase) {
    case "code":
    case "choose":
      return { text: "Waiting for you", tone: "attention" };
    case "working":
    case "fetching":
      return { text: state.message || "Starting", tone: "busy" };
    case "failed":
      return { text: "Sync failed", tone: "problem" };
    case "expired":
      return { text: "Sync timed out", tone: "problem" };
    case "canceled":
      return { text: "Canceled", tone: "neutral" };
    case "done": {
      const ago = syncedAgo(state);
      const word = state.preview ? "Checked" : "Synced";
      return { text: ago ? word + " " + ago : word, tone: "neutral" };
    }
    case "idle":
      return startsManually(id, state)
        ? { text: "Syncs when you start it", tone: "neutral" }
        : { text: "Never synced", tone: "neutral" };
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
    case "fetching":
      return "Syncing";
    case "done":
      return state.preview ? "Checked" : "Synced";
    case "failed":
      return "Sync failed";
    case "expired":
      return "Sync timed out";
    case "canceled":
      return "Canceled";
    case "idle":
      return "Ready to sync";
  }
}

// Banks the header's "Sync all" starts: any that can start and isn't waiting on the owner.
export function syncable(states: Statuses, now = Date.now()) {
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
