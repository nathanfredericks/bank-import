// Entry point: every 10 s, turns new purchase alert emails into pending budget transactions and sends a notice.
import { S3Client } from "@aws-sdk/client-s3";
import { setTimeout as wait } from "node:timers/promises";
import { notificationsEnabled, notify } from "../shared/notify.ts";
import { postJson, socket } from "../shared/sockets.ts";
import type { PendingReply, PendingTransaction } from "../shared/sync-result.ts";
import { loadConfig } from "./config.ts";
import { purchaseNotice } from "./notice.ts";
import { inbox } from "./inbox.ts";
import { readAlert } from "./read-alert.ts";

const { config, model } = loadConfig();
const actualURL = process.env.PURCHASE_ACTUAL_URL;
if (actualURL && new URL(actualURL).protocol !== "https:") {
  throw new Error("PURCHASE_ACTUAL_URL must use HTTPS");
}
async function createPending(transaction: PendingTransaction) {
  const reply = await postJson<PendingReply>(
    socket("writer-purchase"),
    "/pending",
    transaction,
  );
  if (reply?.alreadyRecorded || !notificationsEnabled()) return;
  try {
    await notify(purchaseNotice(transaction, reply, actualURL));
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
      const { counts } = await scan();
      if (counts.written || counts.held || counts.oversized || counts.retried)
        console.log(JSON.stringify(counts));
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
