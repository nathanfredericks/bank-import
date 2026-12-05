// Questrade refresh-token rotation: the replacement is renamed into place only after the bank replies.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accountId } from "../../../src/banks/Bank.ts";
import { readFixture, silentFlow, syncProblem } from "../../helpers/banks.ts";

const tfsa = accountId("51234567");
const dir = mkdtempSync(join(tmpdir(), "questrade-rotation-"));
const tokenFile = join(dir, "token.json");
process.env.QUESTRADE_ACCOUNT_MAP = JSON.stringify({ [tfsa]: "51234567" });
process.env.QUESTRADE_TOKEN_FILE = tokenFile;
const { Questrade } = await import("../../../src/banks/questrade/Questrade.ts");

const apiServer = "https://api01.iq.questrade.com/";
const tokenUrl = "https://login.questrade.com/oauth2/token";
const oldToken = JSON.stringify({ refreshToken: "old-refresh-token" });

function savedToken() {
  return readFileSync(tokenFile, "utf8");
}
function filesInDir() {
  return readdirSync(dir).sort();
}

// Answers the token POST with `token` and the API with the usual fixtures. While the
// token request is in flight, records what the token file and its folder hold.
function fakeQuestrade(t: test.TestContext, token: () => Response) {
  const during: { saved?: string; files?: string[] } = {};
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === tokenUrl) {
      during.saved = savedToken();
      during.files = filesInDir();
      return token();
    }
    if (url === apiServer + "v1/accounts") {
      return new Response(readFixture("banks/questrade/accounts.json"));
    }
    if (url === apiServer + "v1/accounts/51234567/balances") {
      return new Response(readFixture("banks/questrade/balances-51234567.json"));
    }
    throw new Error("Unexpected request to " + url);
  };
  t.after(() => {
    globalThis.fetch = real;
  });
  return during;
}

function sync() {
  return new Questrade(silentFlow(), [tfsa]).sync();
}

test("the new token replaces the old one only after a successful reply", async (t) => {
  writeFileSync(tokenFile, oldToken);
  const during = fakeQuestrade(
    t,
    () => new Response(readFixture("banks/questrade/token.json")),
  );
  await sync();
  assert.equal(during.saved, oldToken);
  assert.equal(during.files?.length, 2, "the reserved temp file sits beside the token");
  assert.deepEqual(JSON.parse(savedToken()), {
    refreshToken: "fixture-refresh-token-2",
  });
  assert.deepEqual(filesInDir(), ["token.json"]);
});

test("a failed token request leaves the old token and no temp file", async (t) => {
  writeFileSync(tokenFile, oldToken);
  fakeQuestrade(t, () => new Response("busy", { status: 503 }));
  assert.equal(await syncProblem(sync), "unavailable");
  assert.equal(savedToken(), oldToken);
  assert.deepEqual(filesInDir(), ["token.json"]);
});

test("a network failure leaves the old token and no temp file", async (t) => {
  writeFileSync(tokenFile, oldToken);
  fakeQuestrade(t, () => {
    throw new TypeError("fetch failed");
  });
  assert.equal(await syncProblem(sync), "unavailable");
  assert.equal(savedToken(), oldToken);
  assert.deepEqual(filesInDir(), ["token.json"]);
});

test("a rejected token leaves the old token and no temp file", async (t) => {
  writeFileSync(tokenFile, oldToken);
  fakeQuestrade(t, () => new Response("{}", { status: 400 }));
  assert.equal(await syncProblem(sync), "credentials");
  assert.equal(savedToken(), oldToken);
  assert.deepEqual(filesInDir(), ["token.json"]);
});

test("a spent token's replacement is saved even when the rest of the reply is bad", async (t) => {
  writeFileSync(tokenFile, oldToken);
  fakeQuestrade(
    t,
    () =>
      new Response(
        JSON.stringify({
          refresh_token: "replacement-refresh-token",
          api_server: "http://not-https.example/",
        }),
      ),
  );
  assert.equal(await syncProblem(sync), "incomplete");
  assert.deepEqual(JSON.parse(savedToken()), {
    refreshToken: "replacement-refresh-token",
  });
  assert.deepEqual(filesInDir(), ["token.json"]);
});
