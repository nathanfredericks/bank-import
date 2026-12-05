import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { z } from "zod";
import { required } from "../../shared/env.ts";
import { ConnectionError, throttled } from "../connection-errors.ts";
import type { ReaderFlow } from "../../sync/attempt.ts";
import type { BalanceSnapshot } from "../../ynab/plan.ts";
import {
  accountList,
  accountNumbers,
  balances,
  renewedToken,
  savedToken,
} from "./schemas.ts";

const tokenUrl = "https://login.questrade.com/oauth2/token";
const accountMapJson = required("QUESTRADE_ACCOUNT_MAP");
const tokenPath = resolve(required("QUESTRADE_TOKEN_FILE"));

// The configured account numbers, in the order of the expected account ids.
function linkedNumbers(ids: string[]) {
  const invalid = new ConnectionError(
    "incomplete",
    "Check the Questrade account mapping for your linked accounts.",
  );
  let map: Map<string, string>;
  try {
    map = new Map(
      Object.entries(accountNumbers.parse(JSON.parse(accountMapJson))),
    );
  } catch {
    throw invalid;
  }
  if (map.size !== ids.length || new Set(map.values()).size !== map.size)
    throw invalid;
  return ids.map((id) => {
    const number = map.get(id);
    if (number === undefined) throw invalid;
    return { id, number };
  });
}

function checkStatus(response: Response, step: string) {
  if (response.status === 429)
    throw throttled(response.headers.get("retry-after"));
  if (response.status !== 200) {
    throw new ConnectionError(
      "unavailable",
      `Questrade ${step} returned HTTP ${response.status}.`,
    );
  }
}

function unexpected(step: string) {
  return new ConnectionError(
    "incomplete",
    `Questrade ${step} returned an unexpected response.`,
  );
}

async function parse<T extends z.ZodType>(
  schema: T,
  response: Response,
  step: string,
) {
  try {
    return schema.parse(await response.json());
  } catch {
    throw unexpected(step);
  }
}

async function renew(path: string, refreshToken: string, flow: ReaderFlow) {
  flow.progress("Renewing access with Questrade");
  // Each refresh token works once: reserve the file before spending it, and save the
  // replacement before using the new access token.
  const temp = path + "." + randomUUID() + ".tmp";
  const file = await open(temp, "wx", 0o600);
  try {
    flow.signal.throwIfAborted();
    // Once dispatched, the replacement is saved even if the attempt is canceled.
    const response = await fetch(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    if (response.status === 400) {
      throw new ConnectionError(
        "credentials",
        "Questrade rejected the saved authorization. Reconnect your account.",
      );
    }
    checkStatus(response, "token renewal");
    const body: unknown = await response.json().catch(() => {
      throw unexpected("token renewal");
    });
    // The old token is spent, so the new one is saved before anything else is checked.
    const replacement = renewedToken
      .pick({ refresh_token: true })
      .safeParse(body);
    if (!replacement.success) throw unexpected("token renewal");
    await file.writeFile(
      JSON.stringify({ refreshToken: replacement.data.refresh_token }),
      "utf8",
    );
    await file.sync();
    await rename(temp, path);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    const renewed = renewedToken.safeParse(body);
    if (!renewed.success) throw unexpected("token renewal");
    return {
      accessToken: renewed.data.access_token,
      apiServer: renewed.data.api_server,
    };
  } finally {
    await file.close();
    await unlink(temp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function get(
  token: { accessToken: string; apiServer: string },
  resource: string,
  step: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const response = await fetch(new URL(resource, token.apiServer), {
    headers: { authorization: "Bearer " + token.accessToken },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    redirect: "error",
  });
  if (response.status === 401) {
    throw new ConnectionError(
      "credentials",
      "Questrade rejected the renewed authorization.",
    );
  }
  checkStatus(response, step);
  return response;
}

async function readRefreshToken() {
  try {
    return savedToken.parse(JSON.parse(await readFile(tokenPath, "utf8")))
      .refreshToken;
  } catch {
    throw new ConnectionError(
      "credentials",
      "Check the saved Questrade authorization.",
    );
  }
}

async function readEquity(
  token: { accessToken: string; apiServer: string },
  accountNumber: string,
  signal: AbortSignal,
) {
  const resource = "v1/accounts/" + accountNumber + "/balances";
  const response = await get(token, resource, "balances", signal);
  const { combinedBalances } = await parse(balances, response, "balances");
  const [cad, otherCad] = combinedBalances.filter(
    (balance) => balance.currency === "CAD",
  );
  if (!cad || otherCad) {
    throw new ConnectionError(
      "incomplete",
      "Questrade did not return one Canadian-dollar equity balance.",
    );
  }
  return Math.round(cad.totalEquity * 1000) || 0;
}

export async function readLive(ids: string[], flow: ReaderFlow) {
  flow.signal.throwIfAborted();
  const linked = linkedNumbers(ids);
  try {
    flow.progress("Checking your Questrade connection");
    const token = await renew(tokenPath, await readRefreshToken(), flow);
    const accountsResponse = await get(
      token,
      "v1/accounts",
      "account list",
      flow.signal,
    );
    const { accounts: listedAccounts } = await parse(
      accountList,
      accountsResponse,
      "account list",
    );
    const listed = new Set(listedAccounts.map((account) => account.number));
    if (linked.some(({ number }) => !listed.has(number))) {
      throw new ConnectionError(
        "incomplete",
        "Questrade did not return all your linked accounts.",
      );
    }
    flow.signal.throwIfAborted();
    flow.connected();
    flow.progress("Reading your Canadian-dollar equity");
    const accounts = [];
    for (const { id, number } of linked) {
      accounts.push({
        id,
        balanceMilliunits: await readEquity(token, number, flow.signal),
      });
    }
    flow.signal.throwIfAborted();
    return { kind: "balances", accounts } satisfies BalanceSnapshot;
  } catch (error) {
    flow.signal.throwIfAborted();
    if (error instanceof ConnectionError) throw error;
    throw new ConnectionError(
      "unavailable",
      "The Questrade connection could not finish.",
    );
  }
}
