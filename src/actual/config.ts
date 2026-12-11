// The existing bank and mail maps identify source accounts. The migration map resolves them to Actual.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { modelFromEnv } from "../shared/ai.ts";
import { loadBankSettings } from "../ynab/config.ts";

const accountMap = z.record(z.uuid(), z.uuid());
const suppressedImports = z.record(z.uuid(), z.array(z.string().min(1)));

export function loadActualConfig(env: NodeJS.ProcessEnv) {
  const stateDir = z.string().min(1).parse(env.STATE_DIR);
  const serverURL = z.url({ protocol: /^https$/ }).parse(env.ACTUAL_SERVER_URL);
  const sourceToActual = accountMap.parse(JSON.parse(env.ACTUAL_ACCOUNT_MAP ?? "{}"));
  const banks = loadBankSettings(env);
  const suppressionPath = z.string().min(1).parse(env.ACTUAL_IMPORT_TOMBSTONES_PATH);
  const suppressed = suppressedImports.parse(JSON.parse(gunzipSync(readFileSync(suppressionPath)).toString()));
  for (const bank of Object.values(banks)) {
    for (const source of Object.values(bank.accountMap)) {
      if (source !== null && !sourceToActual[source]) {
        throw new Error("An enabled bank account is absent from the Actual migration map");
      }
    }
  }

  return {
    client: {
      serverURL,
      sessionToken: z.string().min(1).parse(env.ACTUAL_SESSION_TOKEN),
      syncId: z.uuid().parse(env.ACTUAL_SYNC_ID),
      encryptionPassword: env.ACTUAL_ENCRYPTION_PASSWORD || undefined,
      dataDir: join(stateDir, "actual"),
    },
    journalDir: join(stateDir, "actual-import-journal"),
    writeEnabled: env.ACTUAL_WRITE_ENABLED === "true",
    adjustmentPayeeId: z.uuid().parse(env.ACTUAL_ADJUSTMENT_PAYEE_ID),
    sourceToActual,
    suppressed,
    banks,
    model: modelFromEnv(env),
    paymentProcessors: (env.PAYMENT_PROCESSORS ?? "").split(",").map((name) => name.trim()).filter(Boolean),
  };
}

export type ActualConfig = ReturnType<typeof loadActualConfig>;

