// Sends Pushover notifications when they are configured.
const { NOTIFICATIONS_ENABLED, PUSHOVER_TOKEN, PUSHOVER_USER } = process.env;

function credentials() {
  if (NOTIFICATIONS_ENABLED !== "true" || !PUSHOVER_TOKEN || !PUSHOVER_USER) {
    return undefined;
  }
  return { token: PUSHOVER_TOKEN, user: PUSHOVER_USER };
}

export function notificationsEnabled() {
  return credentials() !== undefined;
}

export async function notify(notice: {
  title: string;
  message: string;
  url: string;
  urlTitle: string;
  priority?: number; // Pushover priority, -2 to 2; Pushover's default is 0
  sound?: string; // Pushover sound name; the user's default when left out
}) {
  const keys = credentials();
  if (!keys) throw new Error("Notifications are not configured");
  const response = await fetch("https://api.pushover.net/1/messages.json", {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      token: keys.token,
      user: keys.user,
      title: notice.title,
      message: notice.message,
      url: notice.url,
      url_title: notice.urlTitle,
      ...(notice.priority !== undefined && { priority: String(notice.priority) }),
      ...(notice.sound !== undefined && { sound: notice.sound }),
    }),
  });
  if (!response.ok) throw new Error("Notification delivery failed");
}
