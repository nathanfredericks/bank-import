// CLI that Ofelia runs to start a bank's scheduled sync: node src/sync/scheduled-sync.ts <bank>.
import { bankSchema } from "../shared/connection-status-schemas.ts";
import { postLocal, socket } from "../shared/sockets.ts";

// Questrade closes at 16:00 New York; Ofelia runs hourly in the container time
// zone, so Questrade runs only at 16:00 New York on weekdays.
export function questradeDue(now: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  return (
    parts.hour === "16" && parts.weekday !== "Sat" && parts.weekday !== "Sun"
  );
}

// Runs only as the CLI, not when a test imports questradeDue.
if (import.meta.main) {
  const bank = bankSchema.parse(process.argv[2]);
  if (bank === "questrade" && !questradeDue(new Date())) process.exit(0);
  await postLocal(socket(bank), "/schedule", null);
}
