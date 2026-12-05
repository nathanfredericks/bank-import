// Entry point for pending transactions: scans purchase alert emails and sends them to YNAB import.
import { S3Client } from "@aws-sdk/client-s3";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { required } from "../shared/env.ts";
import { bankLabels } from "../shared/banks.ts";
import {
  postLocal,
  PURCHASE_STATUS_DIR,
  PURCHASE_STATUS_FILE,
  socket,
} from "../shared/sockets.ts";
import { notificationsEnabled, notify } from "../shared/notify.ts";
import {
  purchaseScanner,
  purchaseSource,
  type PurchaseScan,
} from "./inbox.ts";
import { writeJson } from "../shared/state.ts";

function loadConfig() {
  try {
    const source = purchaseSource.parse(
      JSON.parse(required("PURCHASE_CONFIG")),
    );
    const config = {
      ...source,
      receivedSince: new Date(required("MAIL_HANDOFF_AT")),
    };
    if (!Number.isFinite(config.receivedSince.getTime()))
      throw new Error("Invalid purchase handoff time");
    return config;
  } catch {
    throw new Error("Purchase mail configuration is invalid.");
  }
}
const config = loadConfig();
const client = new S3Client({});
const statusPath = join(PURCHASE_STATUS_DIR, PURCHASE_STATUS_FILE);
let published: string | undefined;
function publishStatus(issues: PurchaseScan["issues"]) {
  // The update mode server accepts at most 8 issues.
  const status = { issues: issues.slice(0, 8) };
  const json = JSON.stringify(status);
  if (json !== published) {
    writeJson(statusPath, status);
    published = json;
  }
}
let lastFailure: string | undefined;
let stopping = false;
process.once("SIGTERM", () => {
  stopping = true;
});
process.once("SIGINT", () => {
  stopping = true;
});
const scan = purchaseScanner(config, client, async (p) => {
  await postLocal(socket("writer-purchase"), "/pending", p);
  if (!notificationsEnabled()) return;
  try {
    const label = bankLabels[p.bank];
    const amount = new Intl.NumberFormat("en-CA", {
      style: "currency",
      currency: "CAD",
    }).format(-p.amountMilliunits / 1000);
    await notify({
      title: label + " purchase approved",
      message:
        amount +
        (p.descriptor ? " at " + p.descriptor : "") +
        " on your " +
        label +
        " card.",
      url: "ynab://",
      urlTitle: "Open YNAB",
    });
  } catch {
    console.error("Purchase notification could not be confirmed.");
  }
});
const consumptionEnabled = process.env.MAIL_CONSUMPTION_ENABLED === "true";
while (!stopping) {
  if (consumptionEnabled) {
    try {
      const { counts, issues } = await scan();
      if (counts.written || counts.held || counts.oversized)
        console.log(JSON.stringify(counts));
      publishStatus(issues);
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
