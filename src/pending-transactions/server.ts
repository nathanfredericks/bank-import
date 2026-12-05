// Entry point: every 10 s, turns new purchase alert emails into pending YNAB transactions and sends a notice.
import { S3Client } from "@aws-sdk/client-s3";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { bankLabels } from "../shared/banks.ts";
import { notificationsEnabled, notify } from "../shared/notify.ts";
import {
  postJson,
  PURCHASE_STATUS_DIR,
  PURCHASE_STATUS_FILE,
  socket,
} from "../shared/sockets.ts";
import { writeJson } from "../shared/state.ts";
import type { PendingReply, PendingTransaction } from "../shared/sync-result.ts";
import { loadConfig } from "./config.ts";
import { inbox, type Issue } from "./inbox.ts";
import { readAlert } from "./read-alert.ts";

const { config, model } = loadConfig();
const statusPath = join(PURCHASE_STATUS_DIR, PURCHASE_STATUS_FILE);
let published: string | undefined;

// The update mode page shows these; it accepts at most 8.
function publishIssues(issues: Issue[]) {
  const status = { issues: issues.slice(0, 8) };
  const json = JSON.stringify(status);
  if (json === published) return;
  writeJson(statusPath, status);
  published = json;
}

async function createPending(transaction: PendingTransaction) {
  const reply = await postJson<PendingReply>(
    socket("writer-purchase"),
    "/pending",
    transaction,
  );
  if (!notificationsEnabled()) return;
  const bank = bankLabels[transaction.bank];
  const payee = reply?.payeeName ?? transaction.merchant ?? bank;
  const amount = new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "CAD",
  }).format(-transaction.amountMilliunits / 1000);
  try {
    await notify({
      title: bank + " purchase approved",
      message: amount + " at " + payee + " on your " + bank + " card.",
      url: "ynab://",
      urlTitle: "Open YNAB",
    });
  } catch {
    console.error("Purchase notification could not be confirmed.");
  }
}

let stopping = false;
process.once("SIGTERM", () => (stopping = true));
process.once("SIGINT", () => (stopping = true));

const scan = inbox(
  config,
  new S3Client({}),
  (email) => readAlert(email, config, model),
  createPending,
);
const enabled = process.env.MAIL_CONSUMPTION_ENABLED === "true";
let lastFailure: string | undefined;
while (!stopping) {
  if (enabled) {
    try {
      const { counts, issues } = await scan();
      if (counts.written || counts.held || counts.oversized || counts.retried)
        console.log(JSON.stringify(counts));
      publishIssues(issues);
      lastFailure = undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== lastFailure)
        console.error("Purchase mail scan did not finish: " + reason);
      lastFailure = reason;
    }
  }
  if (!stopping) await wait(10_000);
}
