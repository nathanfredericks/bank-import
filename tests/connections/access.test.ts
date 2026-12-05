// Tests for who may open the connections page and the page headers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  authorized,
  pageHeaders,
  upgradeAllowed,
} from "../../src/connections/access.ts";

const origin = "https://import.example.ts.net";
const owner = "owner@example.com";
const good = {
  "tailscale-user-login": "Owner@Example.com",
  host: "import.example.ts.net",
};

test("only the owner on the public host is authorized", () => {
  assert.equal(authorized(good, owner, origin), true);
  assert.equal(
    authorized(
      { ...good, "tailscale-user-login": "other@example.com" },
      owner,
      origin,
    ),
    false,
  );
  assert.equal(authorized({ host: good.host }, owner, origin), false);
  assert.equal(
    authorized({ ...good, host: "127.0.0.1:41874" }, owner, origin),
    false,
  );
});

test("a live socket upgrade also needs the page origin and the /live path", () => {
  const req = { headers: { ...good, origin }, url: "/live" };
  assert.equal(upgradeAllowed(req, owner, origin), true);
  assert.equal(
    upgradeAllowed(
      { ...req, headers: { ...good, origin: "https://evil.example" } },
      owner,
      origin,
    ),
    false,
  );
  assert.equal(upgradeAllowed({ ...req, headers: good }, owner, origin), false);
  assert.equal(upgradeAllowed({ ...req, url: "/" }, owner, origin), false);
});

test("the page is served uncached with a script-hash content security policy", () => {
  const headers = pageHeaders(origin, "HASH");
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.equal(headers["referrer-policy"], "no-referrer");
  const csp = headers["content-security-policy"];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'sha256-HASH'/);
  assert.match(csp, /connect-src 'self' wss:\/\/import\.example\.ts\.net/);
  assert.match(csp, /frame-ancestors 'none'/);
});
