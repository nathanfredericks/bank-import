// Who may open the connections page: the owner's Tailscale login, the public Host and Origin, and the page CSP.
import type { IncomingHttpHeaders } from "node:http";

/** Only the owner's Tailscale identity, reaching the public host name, may open the page. */
export function authorized(
  headers: IncomingHttpHeaders,
  owner: string,
  origin: string,
) {
  const identity = headers["tailscale-user-login"];
  return (
    typeof identity === "string" &&
    identity.toLowerCase() === owner &&
    headers.host === new URL(origin).host
  );
}

export function upgradeAllowed(
  req: { headers: IncomingHttpHeaders; url?: string },
  owner: string,
  origin: string,
) {
  return (
    authorized(req.headers, owner, origin) &&
    req.headers.origin === origin &&
    req.url === "/live"
  );
}

export function pageHeaders(origin: string, scriptHash: string) {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; script-src 'sha256-" +
      scriptHash +
      "'; style-src 'unsafe-inline'; img-src data:; connect-src 'self' " +
      origin.replace(/^https:/, "wss:") +
      "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
}
