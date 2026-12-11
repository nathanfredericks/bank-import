// Pushover notices when a connection needs attention on the connections page: a code during a
// scheduled sync, a login problem, or scheduled syncs that keep failing.
import { alerts, fillBank } from "../shared/messages.ts";
import { z } from "zod";
import { bankIds, bankLabels, type BankId } from "../shared/banks.ts";
import { failStreakLimit, type Status } from "../shared/connection-status.ts";
import { notificationsEnabled, notify } from "../shared/notify.ts";
import { readJson, writeJson } from "../shared/state.ts";

const DAY_MS = 86_400_000;

// connection-notices.json: when the last notice went out, and each open issue.
// "pending" issues haven't been sent yet; they go out together with the next notice.
// Files from before the queue store `true`, meaning the issue was notified.
const noticeFileSchema = z.object({
  last: z.number(),
  open: z.partialRecord(
    z.enum(bankIds),
    z.enum(["notified", "pending"]).or(
      z.literal(true).transform(() => "notified" as const),
    ),
  ),
});
type NoticeFile = z.infer<typeof noticeFileSchema>;

type Issue = { title: string; message: string; urlTitle: string };

// What the owner should be told about this status, if anything.
function issueFor(state: Status): Issue | undefined {
  const label = bankLabels[state.bank];
  if (
    state.source === "schedule" &&
    (state.phase === "code" || state.phase === "choose")
  ) {
    return {
      title: fillBank(alerts.needsCodeTitle, label),
      message: alerts.needsCode,
      urlTitle: "View connection",
    };
  }
  if (
    state.phase === "failed" &&
    (state.problem === "credentials" || state.problem === "blocked")
  ) {
    return {
      title: fillBank(alerts.pausedTitle, label),
      message: state.message,
      urlTitle: "View issue",
    };
  }
  if (
    (state.phase === "failed" || state.phase === "expired") &&
    (state.failStreak ?? 0) >= failStreakLimit
  ) {
    return {
      title: fillBank(alerts.failingTitle(state.failStreak ?? failStreakLimit), label),
      message: state.message,
      urlTitle: "View connection",
    };
  }
}

// Sends at most one notice a day. Issues that open in between wait and go out together.
export class ConnectionAlerts {
  private readonly path: string;
  private readonly origin: string;
  private readonly notices: NoticeFile;
  // The latest issue for each connection, so a waiting notice can say what is wrong.
  private readonly issues: Partial<Record<BankId, Issue>> = {};

  constructor(path: string, origin: string) {
    this.path = path;
    this.origin = origin;
    this.notices = readJson(path, noticeFileSchema) ?? { last: 0, open: {} };
  }

  async statusChanged(state: Status) {
    if (!notificationsEnabled()) return;
    const { open } = this.notices;
    if (state.phase === "done" && open[state.bank]) {
      delete open[state.bank];
      delete this.issues[state.bank];
      this.save();
      return;
    }
    const issue = issueFor(state);
    if (issue) this.issues[state.bank] = issue;
    if (issue && !open[state.bank]) {
      open[state.bank] = "pending";
      this.save();
    }
    await this.sendPending();
  }

  // Sends every waiting issue in one notice, if a notice is due. Also called hourly.
  async sendPending() {
    if (!notificationsEnabled()) return;
    const waiting = bankIds.filter(
      (bank) => this.notices.open[bank] === "pending",
    );
    if (!waiting.length || Date.now() - this.notices.last < DAY_MS) return;
    this.notices.last = Date.now();
    for (const bank of waiting) this.notices.open[bank] = "notified";
    this.save();
    await notify(this.noticeFor(waiting));
  }

  private noticeFor(banks: BankId[]) {
    const [only] = banks;
    if (banks.length === 1 && only) {
      const issue = this.issues[only] ?? {
        title: fillBank(alerts.attentionTitle, bankLabels[only]),
        message: alerts.attention,
        urlTitle: "View connection",
      };
      return { ...issue, url: this.origin + "/#" + only };
    }
    return {
      title: alerts.manyTitle(banks.length),
      message: banks
        .map((bank) => this.issues[bank]?.title ?? bankLabels[bank])
        .join("\n"),
      url: this.origin + "/",
      urlTitle: "View connections",
    };
  }

  private save() {
    writeJson(this.path, this.notices);
  }
}
