// The raw JSON Questrade's OAuth and REST APIs return, the saved token file, and QUESTRADE_ACCOUNT_MAP.
import { z } from "zod";

export const savedToken = z.object({ refreshToken: z.string().min(1) });

export const renewedToken = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  api_server: z.url({ protocol: /^https$/ }),
});

export const accountList = z.object({
  accounts: z.array(z.object({ number: z.string().regex(/^\d+$/) })),
});

export const balances = z.object({
  combinedBalances: z.array(
    z.object({ currency: z.string(), totalEquity: z.number() }),
  ),
});

export const accountNumbers = z.record(z.uuid(), z.string().regex(/^\d+$/));
