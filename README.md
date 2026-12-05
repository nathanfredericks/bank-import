# bank-import

Syncs balances and posted transactions from BMO, Rogers Bank, EQ Bank, NBDB, Tangerine, American Express Canada and Questrade with a headless browser (Questrade uses its API) and imports them to YNAB. Purchase alert emails from S3 become pending YNAB transactions. One connections page shows each connection's progress and takes MFA choices and codes.

## Vocabulary

Folders, files and classes use these words.

| Term | Meaning here |
| --- | --- |
| Bank | BMO, Rogers Bank, EQ Bank, NBDB, Tangerine, American Express, Questrade |
| Connection | Our saved login and browser profile at one bank (Plaid's "Item") |
| Sync | One run that logs in and pulls accounts, transactions or balances; its output is a sync result |
| Connections page | The private page where you pick an MFA method, enter a code, or start a sync (Compose service `owner`) |
| Import | Writing synced transactions to YNAB with import IDs (Compose service `writer`) |
| Reconcile | The YNAB balance adjustment for investment and balance-only accounts |
| Pending transaction | Made from a purchase alert email before the bank posts it; YNAB matches it later (Compose service `mail`) |
| Payee matching | Choosing the YNAB payee for a merchant descriptor |

Compose service names, env names, socket roles (`writer-<bank>`, `writer-purchase`), S3 tags and the problem kinds in `status.json` keep their old strings.

## Where to find things

| Path | What it does |
| --- | --- |
| `src/connections/server.ts` | Entry for `owner`: serves the page, relays WebSocket messages to each connection |
| `src/connections/access.ts` | Who may open the page: Tailscale login, Host/Origin, CSP |
| `src/connections/alerts.ts` | Pushover notices when a connection needs attention on the connections page |
| `src/connections/web/` | The React page; its own package and build |
| `src/sync/server.ts` | Entry for each bank service: runs syncs, hands results to YNAB import |
| `src/sync/attempt.ts` | One sync's lifecycle: start, ask for MFA, timeouts, cancel |
| `src/sync/scheduled-sync.ts` | CLI that Ofelia runs; also the Questrade 16:00 rule |
| `src/banks/Bank.ts` | Base class: `sync()`, account matching, MFA prompts, import-ID helpers |
| `src/banks/BrowserBank.ts` | Base class for website logins: open tab, `login()`, `readAccounts()`, keep tab |
| `src/banks/browser.ts` | Launches Chrome with the saved profile; keeps a tab open between syncs |
| `src/banks/connection-errors.ts` | `ConnectionError` and the problem kinds |
| `src/banks/money.ts` | Dollars to milliunits without float rounding |
| `src/banks/all-banks.ts` | Bank id to class |
| `src/banks/<bank>/` | One class per bank, plus `schemas.ts` for its raw JSON |
| `src/ynab/server.ts` | Entry for `writer`, the only service with the YNAB token |
| `src/ynab/config.ts` | `YNAB_*` settings: account map, cutoffs, adjustment payee |
| `src/ynab/api.ts` | YNAB HTTP calls |
| `src/ynab/new-transactions.ts` | Which synced transactions aren't in YNAB yet (dedupe and cutoff) |
| `src/ynab/reconcile.ts` | Balance adjustments per account |
| `src/ynab/import.ts` | Preview or import a sync result; create a pending transaction |
| `src/ynab/payee-matching.ts` | Cleans a merchant and asks the model for a YNAB payee |
| `src/pending-transactions/server.ts` | Entry for `mail`: scans S3 every 10 s |
| `src/pending-transactions/inbox.ts` | S3 scanning, tags, Message-ID dedupe, held issues |
| `src/pending-transactions/read-alert.ts` | DMARC check, account choice, AI decoding, amount check |
| `src/pending-transactions/check-email.ts` | CLI: decodes one `.eml` locally, read-only |
| `src/shared/` | Bank ids, connection status, sync result format, AI client, sockets, small utilities |
| `tests/` | Mirrors `src/`; `npm test` |

## Banks

| Bank | Started by | Notes |
| --- | --- | --- |
| BMO | Ofelia, `0 0 */4 * * *` | 90-day window |
| Rogers Bank | Ofelia, `0 0 */4 * * *` | 10-day window |
| NBDB | Ofelia, `0 0 17 * * MON-FRI` | |
| Questrade | Ofelia, hourly; `src/sync/scheduled-sync.ts` runs it only at 16:00 New York on weekdays | Refreshes its token on every run |
| EQ Bank | Connections page only | 90-day window; `YNAB_EQ_CUTOFF_DATE` |
| Tangerine | Connections page only; Compose profile `tangerine` | `TANGERINE_START_DATE`; `YNAB_TANGERINE_CUTOFF_DATE` |
| American Express | Connections page only; Compose profile `amex` | `AMEX_START_DATE`; `YNAB_AMEX_CUTOFF_DATE` |

Ofelia is not part of `compose.yaml`; it reads the labels. They are enabled only when `SCHEDULES_ENABLED=true`. Each job runs `node src/sync/scheduled-sync.ts <bank>`, which posts `/schedule` to that bank's service.

Start dates are inclusive and must be reached by the history the bank returns, or the sync fails. Cutoff dates are inclusive: import skips rows on or before them.

There is no CAPTCHA solving. When Tangerine or Amex shows a challenge, the sync fails as `blocked`.

## Connections page

The `owner` service (`src/connections/server.ts`) listens on `127.0.0.1:41874`, host network. It serves the page only when the `Tailscale-User-Login` header equals `TAILSCALE_OWNER` and the `Host` header matches `PUBLIC_ORIGIN`; the WebSocket also needs that `Origin`. Put Tailscale Serve in front of it.

A sync that needs an MFA method or code asks for it on the page. The code goes to the bank's service over its socket and stays in memory. A sync waits 90 s for the bank and 300 s for you. While YNAB import runs it waits up to 10 minutes instead; if that runs out, the sync fails as `incomplete` and asks you to check YNAB before retrying.

Scheduled syncs that stop for a method or code, and failures with problem `credentials` or `blocked`, mark that connection until it next succeeds. When `NOTIFICATIONS_ENABLED=true`, a Pushover notice goes out at most once a day across all banks. A connection that needs attention on the connections page while a notice is not yet due waits in a queue, and goes out with the next notice, combined with any others.

## Pending transactions

The `mail` service reads purchase alert emails from S3:

1. The sender must pass DMARC and match a `PURCHASE_CONFIG` route by address and subject; for BMO and Rogers Bank the card's last 4 digits pick the account. Emails that match no route never reach the AI.
2. The model reads the amount, merchant and date from every alert. The amount must appear in the email text (thousands commas removed), or the email is held. The model's date is used only within the 31 days before the email was sent; otherwise the email's Halifax date.
3. An AI network error, timeout, 429 or 5xx leaves the email untagged, so the next scan retries it. Other failures hold the email; held emails from a known bank show an issue on the connections page.
4. The `writer` creates the transaction `uncleared` and unapproved, without an import ID, and replies with the matched payee, which the Pushover notice shows.

S3 tags record each outcome, and the Message-ID stops a second copy. Only mail sent after `MAIL_HANDOFF_AT` is read.

## Payee matching

Used by the `writer` for pending transactions and newly imported transactions (after dedupe, in chunks of 20). Prefixes like `SQ *` and any `PAYMENT_PROCESSORS` names are stripped. The model gets the full YNAB payee list (excluding deleted, transfer, adjustment, Starting Balance and Reconciliation payees) and either picks one or names a new payee in Title Case. Each call has 30 s, the whole step 120 s. Any failure, or no `AI_API_KEY` in `writer.env`, falls back to the bank's own text, so imports never fail because of the AI. Preview mode makes no AI calls.

Email bodies and merchant names go to the AI provider. See [AI](#ai) for the privacy settings.

## AI

The `mail` and `writer` services ask a model through the Responses API (`/responses`) with a strict JSON schema, over HTTPS only, 30 s per call. Both read the same settings, set in `mail.env` and `writer.env`:

| Setting | Required | Default |
| --- | --- | --- |
| `AI_API_KEY` | yes for `mail` (it won't start without it); no for `writer` (without it, no payee matching and payees keep the bank's text) | |
| `AI_MODEL` | no | `google/gemini-3.8-flash` |
| `AI_REASONING_EFFORT` | no; `minimal`, `low`, `medium` or `high` | `medium` |
| `AI_BASE_URL` | no | `https://openrouter.ai/api/v1` |

The default model was chosen by the earlier payee evaluation: it picked the right payee 86% of the time where history couldn't decide.

Every request sends `reasoning: {effort}`. On OpenRouter it also sends `provider: {require_parameters: true, data_collection: "deny", zdr: true}`: only providers that support every parameter, don't collect data and retain nothing (zero data retention) are used.

To use OpenAI instead, set `AI_BASE_URL=https://api.openai.com/v1` and `AI_MODEL` to an OpenAI model name. Requests to any host other than OpenRouter send `store: false` and no `provider` object.

## Services

Each service is one `compose.yaml` entry. Services talk over unix sockets in named volumes under `/run/bank-import`.

- `owner`: the connections page. Mounts every bank service's socket volume read-only.
- `bmo`, `rogers-bank`, `eq-bank`, `nbdb`, `tangerine`, `amex`, `questrade`: `src/sync/server.ts` for one `BANK_ID`. Each has its own `/state` volume (browser profile in `/state/profile`). The browser banks use `browser-seccomp.json` and 512 MB shared memory, with Rebrowser Playwright. `bmo`, `eq-bank`, `nbdb`, `tangerine` and `amex` drive Google Chrome through the Compose `chrome` anchor; `rogers-bank` uses the Chromium that Playwright installs and has no proxy.
- `writer`: `src/ynab/server.ts`. One socket per bank plus `purchase`. It checks the whole sync result's accounts before posting to YNAB, then sends new transactions in one bulk request. Imported transactions are `cleared` and unapproved; reconcile adjustments are `reconciled` and approved. With `YNAB_WRITE_ENABLED` not `true` it only logs a preview.
- `mail` (profile `mail`): `src/pending-transactions/server.ts`. It does nothing until `MAIL_CONSUMPTION_ENABLED=true`. It publishes issues for the connections page through the `purchase-status` volume, which `owner` mounts read-only.

Keep the `*-state` volumes when recreating containers.

## Configuration

Compose reads one raw env file per service from `${BANK_SECRET_DIR:-/srv/compose/secrets/bank-import}`: `owner.env`, `writer.env`, `mail.env` and `<service>.env` for each bank. Set in `compose.yaml` itself: `STATE_DIR`, `HOME`, `BANK_ID`, `PROFILE_DIR`, `BROWSER_*`, and the shell variables below.

Shell (read by Compose): `BANK_SECRET_DIR`, `BANK_IMPORT_IMAGE` (default `bank-import:local`), `SCHEDULES_ENABLED` (default `false`), `YNAB_WRITE_ENABLED` (default `false`), `MAIL_CONSUMPTION_ENABLED` (default `false`), and `BMO_`, `EQ_`, `NBDB_`, `TANGERINE_`, `AMEX_` + `BROWSER_PROXY_SERVER` (default empty), which Compose passes to that service as `BROWSER_PROXY_SERVER`.

| Service | Variable | Required | Meaning |
| --- | --- | --- | --- |
| owner | `PUBLIC_ORIGIN` | yes | HTTPS origin of the page |
| owner | `TAILSCALE_OWNER` | yes | Tailscale login allowed in |
| owner | `NOTIFICATIONS_ENABLED`, `PUSHOVER_TOKEN`, `PUSHOVER_USER` | no | Pushover notices; all three needed |
| banks | `EXPECTED_ACCOUNTS` | yes | JSON array of source account UUIDs the bank must return |
| browser banks | `BANK_USERNAME`, `BANK_PASSWORD` | yes | Saved login; read when a sync runs, not checked at startup |
| browser banks | `BROWSER_EXECUTABLE_PATH`, `BROWSER_LAUNCH_ARGS`, `BROWSER_IGNORE_DEFAULT_ARGS`, `REBROWSER_PATCHES_RUNTIME_FIX_MODE` | no | Set by the Compose `chrome` anchor (not used by `rogers-bank`) |
| browser banks | `BROWSER_PROXY_SERVER` | no | Set from the per-service `<BANK>_BROWSER_PROXY_SERVER` shell variable (not for `rogers-bank`) |
| browser banks | `DISPLAY` | no | Otherwise the service starts Xvfb |
| tangerine, amex | `TANGERINE_START_DATE`, `AMEX_START_DATE` | yes | Earliest posted date, `YYYY-MM-DD` |
| questrade | `QUESTRADE_ACCOUNT_MAP` | yes | JSON map of source account UUID to account number |
| questrade | `QUESTRADE_TOKEN_FILE` | yes | Path to a JSON file `{"refreshToken": "..."}` on the volume; rewritten on every run |
| writer | `YNAB_ACCESS_TOKEN`, `YNAB_BUDGET_ID`, `YNAB_ADJUSTMENT_PAYEE_ID` | yes | |
| writer | `YNAB_ACCOUNT_MAP` | no, default `{}` | JSON `{bank: {sourceUuid: ynabAccountId or null}}`; null excludes a source. A bank with no entry is not imported |
| writer | `YNAB_EQ_CUTOFF_DATE`, `YNAB_TANGERINE_CUTOFF_DATE`, `YNAB_AMEX_CUTOFF_DATE` | yes when that bank is in the map | Cutoff date |
| writer | `AI_API_KEY`, `AI_MODEL`, `AI_REASONING_EFFORT`, `AI_BASE_URL` | no | Payee matching; off without a key. See [AI](#ai) |
| writer | `PAYMENT_PROCESSORS` | no | Comma-separated names stripped from merchants, e.g. `Square,Shopify` |
| mail | `PURCHASE_CONFIG` | yes | JSON `{bucket, email: [{bank, ynabAccountId, emailAddress, emailSubject, last4}], banks: {"eq-bank": {alertAccountId}}}`. Every `email` row needs `bank`: `"bmo"` or `"rogers-bank"`; a missing one stops the service at startup |
| mail | `MAIL_HANDOFF_AT` | yes | ISO time; only mail sent after it is read |
| mail | `AI_API_KEY` | yes | Decodes every alert. See [AI](#ai) |
| mail | `AI_MODEL`, `AI_REASONING_EFFORT`, `AI_BASE_URL` | no | See [AI](#ai) |
| mail | `PAYMENT_PROCESSORS` | no | Comma-separated names the model must keep out of the merchant |
| mail | `NOTIFICATIONS_ENABLED`, `PUSHOVER_TOKEN`, `PUSHOVER_USER` | no | As for owner |
| mail | AWS credentials and region | yes | Read by the AWS SDK |

`CONNECTIONS_PORT` and `BANK_IMPORT_RUN_DIR` exist only for tests.

## Deployment

```
docker build -t bank-import:local .
docker compose up -d
docker compose --profile tangerine --profile amex --profile mail up -d
```

The image runs `src/connections/server.ts` unless Compose sets a command.

Recreate every service from one image at the same time: entry paths and the sync result format changed, so an old bank service can't talk to a new `writer`. The Ofelia label commands changed too (`node src/sync/scheduled-sync.ts <bank>`, was `node src/tick.ts <bank>`); update any Ofelia setup outside `compose.yaml`.

### Dry run after this refactor

1. Deploy with `YNAB_WRITE_ENABLED=false SCHEDULES_ENABLED=false MAIL_CONSUMPTION_ENABLED=false`.
2. Start each bank's sync from the connections page. The `writer` preview log should propose only transactions that are really new; this is the live check that import IDs haven't drifted.
3. Run `node src/pending-transactions/check-email.ts <alert.eml>` on one recent alert per bank (needs `PURCHASE_CONFIG` and `AI_API_KEY`).
4. Enable writes, then mail, then schedules.

## Development

Node 24.22.1 (`.node-version`).

```
npm ci && npm run typecheck && npm test
cd src/connections/web && npm ci && npm run typecheck && npm run build
```

`src/connections/web/` builds the connections page, `src/connections/web/index.html`, which the image serves.
