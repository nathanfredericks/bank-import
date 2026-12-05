// Read-only check: prints what one saved .eml alert would become. Never posts or tags anything.
// Usage: node src/pending-transactions/check-email.ts <file.eml>  (needs PURCHASE_CONFIG and AI_API_KEY)
import { readFileSync } from "node:fs";
import { loadConfig } from "./config.ts";
import { parseEmail, readAlert } from "./read-alert.ts";

const path = process.argv[2];
if (!path) {
  console.error("Usage: node src/pending-transactions/check-email.ts <file.eml>");
  process.exit(2);
}
// An old alert is still worth checking, so the handoff time is optional here.
process.env.MAIL_HANDOFF_AT ??= "1970-01-01T00:00:00Z";
const { config, model } = loadConfig();
const email = await parseEmail(readFileSync(path));
console.log(JSON.stringify(await readAlert(email, config, model), null, 2));
