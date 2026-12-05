# bank-import

Reads balances and posted transactions from BMO, Rogers Bank, EQ Bank, NBDB, Tangerine, American Express Canada and Questrade with a headless browser (Questrade uses its API) and writes them to YNAB. Purchase alert emails from S3 are written to YNAB as pending transactions. One owner page shows each bank's progress and takes verification codes.

## Banks

| Bank | Started by | Notes |
| --- | --- | --- |
| BMO | Ofelia, `0 0 */4 * * *` | 90-day window |
| Rogers Bank | Ofelia, `0 0 */4 * * *` | 10-day window |
| NBDB | Ofelia, `0 0 17 * * MON-FRI` | |
| Questrade | Ofelia, hourly; `src/sync/scheduled-sync.ts` runs it only at 16:00 New York on weekdays | Refreshes its token on every run |
| EQ Bank | Owner page only | 90-day window; `YNAB_EQ_CUTOFF_DATE` |
| Tangerine | Owner page only; Compose profile `tangerine` | `TANGERINE_START_DATE`; `YNAB_TANGERINE_CUTOFF_DATE` |
| American Express | Owner page only; Compose profile `amex` | `AMEX_START_DATE`; `YNAB_AMEX_CUTOFF_DATE` |

Ofelia is not part of `compose.yaml`; it reads the labels. They are enabled only when `SCHEDULES_ENABLED=true`. Each job runs `node src/sync/scheduled-sync.ts <bank>`, which posts `/schedule` to that bank's reader.

Start dates are inclusive and must be reached by the history the bank returns, or the read fails. Cutoff dates are inclusive: the writer skips rows on or before them.

CAPTCHA handling and the per-bank bot-protection evidence are recorded in [2Captcha and Bank Bot Protection](/Users/nathanfredericks/Documents/ChatGPT/Bank%20Import/2Captcha%20and%20Bank%20Bot%20Protection.md).

## Owner page

The `owner` service (`src/update-mode/server.ts`) listens on `127.0.0.1:41874`, host network. It serves a page only when the `Tailscale-User-Login` header equals `TAILSCALE_OWNER` and the `Host` header matches `PUBLIC_ORIGIN`; the websocket also needs that `Origin`. Put Tailscale Serve in front of it.

A reader that needs a verification method or code asks for it on the page. The code goes to the reader over its socket and stays in memory. Scheduled runs that stop for a method or code, and failures with problem `credentials` or `blocked`, are marked once per bank until that bank succeeds. When `NOTIFICATIONS_ENABLED=true`, a Pushover notice for them goes out at most once a day across all banks.

## Services

Each service is one `compose.yaml` entry. Services talk over unix sockets in named volumes under `/run/bank-import`.

- `owner`: the page above. Mounts every reader's socket volume read-only.
- `bmo`, `rogers-bank`, `eq-bank`, `nbdb`, `tangerine`, `amex`, `questrade`: `src/sync/server.ts` for one `BANK_ID`. Each has its own `/state` volume (browser profile in `/state/profile`). The browser readers use `browser-seccomp.json` and 512 MB shared memory, with Rebrowser Playwright. `bmo`, `eq-bank`, `nbdb`, `tangerine` and `amex` drive Google Chrome through the Compose `chrome` anchor; `rogers-bank` uses the Chromium that Playwright installs and has no proxy.
- `writer`: `src/ynab/server.ts`. One socket per bank plus `purchase`. It checks the whole snapshot before posting to YNAB. With `YNAB_WRITE_ENABLED` not `true` it only logs a preview.
- `mail` (profile `mail`): `src/pending-transactions/server.ts` reads purchase emails from S3 and sends them to the writer. It does nothing until `MAIL_CONSUMPTION_ENABLED=true`. It publishes issues for the owner page through the `purchase-status` volume, which the owner mounts read-only.

Keep the `*-state` volumes when recreating containers.

## Configuration

Compose reads one raw env file per service from `${BANK_SECRET_DIR:-/srv/compose/secrets/bank-import}`: `owner.env`, `writer.env`, `mail.env` and `<service>.env` for each reader. Set in `compose.yaml` itself: `STATE_DIR`, `HOME`, `BANK_ID`, `PROFILE_DIR`, `BROWSER_*`, and the shell variables below.

Shell (read by Compose): `BANK_SECRET_DIR`, `BANK_IMPORT_IMAGE` (default `bank-import:local`), `SCHEDULES_ENABLED` (default `false`), `YNAB_WRITE_ENABLED` (default `false`), `MAIL_CONSUMPTION_ENABLED` (default `false`), and `BMO_`, `EQ_`, `NBDB_`, `TANGERINE_`, `AMEX_` + `BROWSER_PROXY_SERVER` (default empty), which Compose passes to that service as `BROWSER_PROXY_SERVER`.

| Service | Variable | Required | Meaning |
| --- | --- | --- | --- |
| owner | `PUBLIC_ORIGIN` | yes | HTTPS origin of the page |
| owner | `TAILSCALE_OWNER` | yes | Tailscale login allowed in |
| owner | `NOTIFICATIONS_ENABLED`, `PUSHOVER_TOKEN`, `PUSHOVER_USER` | no | Pushover notices; all three needed |
| readers | `EXPECTED_ACCOUNTS` | yes | JSON array of source account UUIDs the bank must return |
| browser readers | `BANK_USERNAME`, `BANK_PASSWORD` | yes | Saved login; read when a bank is read, not checked at startup |
| browser readers | `BROWSER_EXECUTABLE_PATH`, `BROWSER_LAUNCH_ARGS`, `BROWSER_IGNORE_DEFAULT_ARGS`, `REBROWSER_PATCHES_RUNTIME_FIX_MODE` | no | Set by the Compose `chrome` anchor (not used by `rogers-bank`) |
| browser readers | `BROWSER_PROXY_SERVER` | no | Set from the per-service `<BANK>_BROWSER_PROXY_SERVER` shell variable (not for `rogers-bank`) |
| browser readers | `DISPLAY` | no | Otherwise the reader starts Xvfb |
| tangerine, amex | `TANGERINE_START_DATE`, `AMEX_START_DATE` | yes | Earliest posted date, `YYYY-MM-DD` |
| questrade | `QUESTRADE_ACCOUNT_MAP` | yes | JSON map of source account UUID to account number |
| questrade | `QUESTRADE_TOKEN_FILE` | yes | Path to a JSON file `{"refreshToken": "..."}` on the volume; rewritten on every run |
| writer | `YNAB_ACCESS_TOKEN`, `YNAB_BUDGET_ID`, `YNAB_ADJUSTMENT_PAYEE_ID` | yes | |
| writer | `YNAB_ACCOUNT_MAP` | no, default `{}` | JSON `{bank: {sourceUuid: ynabAccountId or null}}`; null excludes a source. A bank with no entry is not written |
| writer | `YNAB_EQ_CUTOFF_DATE`, `YNAB_TANGERINE_CUTOFF_DATE`, `YNAB_AMEX_CUTOFF_DATE` | yes when that bank is in the map | Cutoff date |
| writer | `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL` | no | Payee matching; the URL defaults to `https://api.openai.com/v1` |
| mail | `PURCHASE_CONFIG` | yes | JSON `{bucket, email: [{bank?, ynabAccountId, emailAddress, emailSubject, last4}], banks: {"eq-bank": {alertAccountId}}}` |
| mail | `MAIL_HANDOFF_AT` | yes | ISO time; only mail received after it is read |
| mail | `NOTIFICATIONS_ENABLED`, `PUSHOVER_TOKEN`, `PUSHOVER_USER` | no | As for owner |
| mail | AWS credentials and region | yes | Read by the AWS SDK |

## Deployment

```
docker build -t bank-import:local .
docker compose up -d
docker compose --profile tangerine --profile amex --profile mail up -d
```

The image runs `src/update-mode/server.ts` unless Compose sets a command.

## Development

Node 24.22.1 (`.node-version`).

```
npm ci && npm run typecheck && npm test
cd src/update-mode/web && npm ci && npm run typecheck && npm run build
```

`src/update-mode/web/` builds the owner page, `src/update-mode/web/index.html`, which the image serves.
