// Pushover notices when a connection needs update mode: a code during a scheduled sync, or a login problem.
import { z } from "zod";
import { bankLabels } from "../shared/banks.ts";
import { bankSchema } from "../shared/connection-status-schemas.ts";
import type { Status } from "../shared/connection-status.ts";
import { notificationsEnabled, notify } from "../shared/notify.ts";
import { readJson, writeJson } from "../shared/state.ts";

const noticeSchema = z.object({
  last: z.number(),
  open: z.partialRecord(bankSchema, z.boolean()),
});

export function connectionAlerts(noticePath: string, origin: string) {
  const notices = readJson(noticePath, noticeSchema) ?? { last: 0, open: {} };
  return async function notifyOwner(state: Status) {
    if (!notificationsEnabled()) return;
    if (state.phase === "done" && notices.open[state.bank]) {
      delete notices.open[state.bank];
      writeJson(noticePath, notices);
      return;
    }
    const scheduledChallenge =
      state.source === "schedule" &&
      (state.phase === "code" || state.phase === "choose");
    const actionableFailure =
      state.phase === "failed" &&
      (state.problem === "credentials" || state.problem === "blocked");
    if ((!scheduledChallenge && !actionableFailure) || notices.open[state.bank]) {
      return;
    }
    notices.open[state.bank] = true;
    const due = Date.now() - notices.last >= 86_400_000;
    if (due) notices.last = Date.now();
    writeJson(noticePath, notices);
    if (!due) return;
    const label = bankLabels[state.bank];
    await notify({
      title: scheduledChallenge
        ? label + " needs verification"
        : label + " imports are paused",
      message: scheduledChallenge
        ? "Verify your connection when you’re ready to import."
        : state.message,
      url: origin + "/#" + state.bank,
      urlTitle: scheduledChallenge ? "View connection" : "View issue",
    });
  };
}
