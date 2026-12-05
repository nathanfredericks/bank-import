// Questrade: renews the saved API token, then reads each linked account's Canadian-dollar equity.
import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { z } from "zod";
import { required } from "../../shared/env.ts";
import type { BalancesSyncResult } from "../../shared/sync-result.ts";
import { Bank } from "../Bank.ts";
import { ConnectionError, throttled } from "../connection-errors.ts";
import {
  accountList,
  accountNumbers,
  balances,
  renewedToken,
  savedToken,
} from "./schemas.ts";

const tokenUrl = "https://login.questrade.com/oauth2/token";
// Parsed at load, so a bad map stops the container at startup.
const accountMap = new Map(
  Object.entries(
    accountNumbers.parse(JSON.parse(required("QUESTRADE_ACCOUNT_MAP"))),
  ),
);
const tokenPath = resolve(required("QUESTRADE_TOKEN_FILE"));

type Token = { accessToken: string; apiServer: string };

export class Questrade extends Bank {
  protected readonly bank = "questrade";

  async sync() {
    const linked = this.linkedAccounts();
    try {
      this.progress("Checking your Questrade connection");
      const token = await this.renew(await readRefreshToken());
      const { accounts } = await this.get(token, "v1/accounts", accountList, "account list");
      // Questrade may list accounts that are not linked; every linked one must be there.
      const listed = new Set(accounts.map((account) => account.number));
      if (linked.some(({ number }) => !listed.has(number))) {
        throw new ConnectionError(
          "incomplete",
          "Questrade did not return all your linked accounts.",
        );
      }
      this.connected();
      this.progress("Reading your Canadian-dollar equity");
      const result = [];
      for (const { id, number } of linked) {
        const { combinedBalances } = await this.get(
          token,
          "v1/accounts/" + number + "/balances",
          balances,
          "balances",
        );
        result.push({ id, balanceMilliunits: cadEquity(combinedBalances) });
      }
      return { kind: "balances", accounts: result } satisfies BalancesSyncResult;
    } catch (error) {
      this.signal.throwIfAborted();
      if (error instanceof ConnectionError) throw error;
      throw new ConnectionError(
        "unavailable",
        "The Questrade connection could not finish.",
      );
    }
  }

  // The configured account number of each expected account, in expected order.
  private linkedAccounts() {
    const invalid = new ConnectionError(
      "incomplete",
      "Check the Questrade account mapping for your linked accounts.",
    );
    const ids = this.expectedAccounts;
    if (
      accountMap.size !== ids.length ||
      new Set(accountMap.values()).size !== accountMap.size
    ) {
      throw invalid;
    }
    return ids.map((id) => {
      const number = accountMap.get(id);
      if (number === undefined) throw invalid;
      return { id, number };
    });
  }

  // Spends the saved refresh token for an access token. Each refresh token works once, so
  // the file is reserved before spending it and the replacement is saved before anything else.
  private async renew(refreshToken: string): Promise<Token> {
    this.progress("Renewing access with Questrade");
    const temp = tokenPath + "." + randomUUID() + ".tmp";
    const file = await open(temp, "wx", 0o600);
    try {
      this.signal.throwIfAborted();
      // Not tied to the sync's signal: once sent, the replacement is saved even if the sync is canceled.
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
      // The old token is spent, so the new one is saved before the rest is checked.
      const replacement = renewedToken
        .pick({ refresh_token: true })
        .safeParse(body);
      if (!replacement.success) throw unexpected("token renewal");
      await file.writeFile(
        JSON.stringify({ refreshToken: replacement.data.refresh_token }),
        "utf8",
      );
      await file.sync();
      await rename(temp, tokenPath);
      const directory = await open(dirname(tokenPath), "r");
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

  // GETs an API resource with the access token and checks the reply against its schema.
  private async get<S extends z.ZodType>(
    token: Token,
    resource: string,
    schema: S,
    step: string,
  ): Promise<z.output<S>> {
    const response = await fetch(new URL(resource, token.apiServer), {
      headers: { authorization: "Bearer " + token.accessToken },
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
      redirect: "error",
    });
    if (response.status === 401) {
      throw new ConnectionError(
        "credentials",
        "Questrade rejected the renewed authorization.",
      );
    }
    checkStatus(response, step);
    try {
      return schema.parse(await response.json());
    } catch {
      throw unexpected(step);
    }
  }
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

function checkStatus(response: Response, step: string) {
  if (response.status === 429) {
    throw throttled(response.headers.get("retry-after"));
  }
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

// The one Canadian-dollar total equity, rounded to the nearest milliunit.
export function cadEquity(combined: z.output<typeof balances>["combinedBalances"]) {
  const [cad, otherCad] = combined.filter((balance) => balance.currency === "CAD");
  if (!cad || otherCad) {
    throw new ConnectionError(
      "incomplete",
      "Questrade did not return one Canadian-dollar equity balance.",
    );
  }
  return Math.round(cad.totalEquity * 1000);
}
