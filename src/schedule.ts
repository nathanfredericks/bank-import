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
