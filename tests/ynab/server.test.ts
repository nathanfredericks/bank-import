// Black-box tests for the YNAB service: real process, real unix sockets, fake YNAB over fetch.
// They check only what other services and YNAB can see, so they hold across the refactor.
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { accountId } from "../../src/banks/Bank.ts";
import {
  readFetchLog,
  scenarioEnv,
  type FakeRoute,
  type RecordedRequest,
} from "../helpers/fake-fetch.ts";
import {
  shortTempDir,
  socketRequest,
  startService,
  waitForFiles,
  type Reply,
} from "../helpers/services.ts";

const service = "src/ynab/server.ts";
const ynab = "https://api.youneedabudget.com/v1/budgets/budget-1";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Halifax" }).format(new Date());

const bmoChequing = accountId("0123 4567-890");
const bmoCard = accountId("5191 2300 1234 5678");
const rogersCard = accountId("4510123456789012");
const questradeTfsa = accountId("51234567");

const accountMap = {
  bmo: { [bmoChequing]: "ynab-bmo-chequing", [bmoCard]: null },
  "rogers-bank": { [rogersCard]: "ynab-rogers" },
  questrade: { [questradeTfsa]: "ynab-tfsa" },
};

// What a bank's sync sends to /snapshot, and what the mail service sends to /pending.
// These two shapes are the only request formats the tests know.
// The body is the sync result itself; the socket says which bank sent it.
function syncResultBody(_bank: string, syncResult: unknown) {
  return JSON.stringify(syncResult);
}
// The merchant as written in the alert travels as `merchant`.
function pendingBody({ descriptor, ...pending }: Record<string, unknown>) {
  return JSON.stringify(descriptor === undefined ? pending : { ...pending, merchant: descriptor });
}
// How the YNAB service says "checked, but YNAB writes are off": 200 {"preview": true}.
function isPreview(reply: Reply) {
  return reply.status === 200 && JSON.parse(reply.body).preview === true;
}

const bmoSync = {
  kind: "posted",
  accounts: [
    {
      id: bmoChequing,
      transactions: [
        { importId: "YNAB:2500000:2026-11-26:1", date: "2026-11-26", amountMilliunits: 2500000, description: "PAYROLL DEPOSIT ACME CO" },
        { importId: "YNAB:-45670:2026-11-18:1", date: "2026-11-18", amountMilliunits: -45670, description: "INTERAC E-TRANSFER SENT" },
        { importId: "YNAB:-45670:2026-11-18:2", date: "2026-11-18", amountMilliunits: -45670, description: "INTERAC E-TRANSFER SENT" },
      ],
    },
    {
      id: bmoCard,
      transactions: [
        { importId: "YNAB:-4350:2026-11-21:1", date: "2026-11-21", amountMilliunits: -4350, description: "TIM HORTONS #1234 HALIFAX NS" },
      ],
    },
  ],
};
const rogersSync = {
  kind: "posted",
  accounts: [
    {
      id: rogersCard,
      transactions: [
        { importId: "YNAB:-61100:2026-11-24:1", date: "2026-11-24", amountMilliunits: -61100, description: "SHELL C12345" },
      ],
    },
  ],
};

function ynabAccount(id: string, balance: number) {
  return {
    id,
    name: id,
    type: "checking",
    on_budget: true,
    closed: false,
    note: null,
    balance,
    cleared_balance: balance,
    uncleared_balance: 0,
    transfer_payee_id: "transfer-" + id,
    deleted: false,
  };
}

const payees = [
  { id: "payee-adjust", name: "Market Value Change", transfer_account_id: null, deleted: false },
  { id: "payee-tims", name: "Tim Hortons", transfer_account_id: null, deleted: false },
  { id: "transfer-ynab-rogers", name: "Transfer : Rogers", transfer_account_id: "ynab-rogers", deleted: false },
];

// One BMO import is already in YNAB (deleted there), so it must not be sent again.
const history = [
  {
    id: "existing-1",
    date: "2026-11-18",
    amount: -45670,
    account_id: "ynab-bmo-chequing",
    import_id: "YNAB:-45670:2026-11-18:1",
    payee_id: null,
    deleted: true,
    approved: true,
    cleared: "cleared",
    transfer_account_id: null,
    import_payee_name_original: "INTERAC E-TRANSFER SENT",
    import_payee_name: null,
  },
];

function ynabRoutes(accounts: FakeRoute["responses"]): FakeRoute[] {
  return [
    { url: ynab + "/accounts", responses: accounts },
    { url: ynab + "/payees", responses: [{ json: { data: { payees, server_knowledge: 1 } } }] },
    { url: ynab + "/transactions", responses: [{ json: { data: { transactions: history, server_knowledge: 1 } } }] },
    { method: "POST", url: ynab + "/transactions", responses: [{ status: 201, respond: "ynabCreateTransactions" }] },
  ];
}

const standardAccounts = [
  {
    json: {
      data: {
        accounts: [
          ynabAccount("ynab-bmo-chequing", 0),
          ynabAccount("ynab-rogers", 0),
          ynabAccount("ynab-tfsa", 500),
        ],
        server_knowledge: 1,
      },
    },
  },
];

async function startYnabService(t: TestContext, writeEnabled: boolean, routes: FakeRoute[]) {
  const dir = shortTempDir(t);
  const runDir = join(dir, "run");
  const fetchEnv = scenarioEnv(dir, { routes });
  const ynabService = startService(t, service, {
    ...fetchEnv,
    BANK_IMPORT_RUN_DIR: runDir,
    YNAB_WRITE_ENABLED: String(writeEnabled),
    YNAB_BUDGET_ID: "budget-1",
    YNAB_ACCESS_TOKEN: "fixture-ynab-token",
    YNAB_ADJUSTMENT_PAYEE_ID: "payee-adjust",
    YNAB_ACCOUNT_MAP: JSON.stringify(accountMap),
  });
  const sockets = ["bmo", "rogers-bank", "eq-bank", "nbdb", "questrade", "tangerine", "amex", "purchase"];
  const socketOf = (source: string) => join(runDir, "writer-" + source, "service.sock");
  await waitForFiles(ynabService, sockets.map(socketOf));
  let seen = 0;
  return {
    socketOf,
    /** Requests the YNAB service made to fake YNAB since the last call. */
    newRequests() {
      const all = readFetchLog(fetchEnv.FAKE_FETCH_LOG);
      const fresh = all.slice(seen);
      seen = all.length;
      return fresh;
    },
    allRequests: () => readFetchLog(fetchEnv.FAKE_FETCH_LOG),
  };
}

type Sent = Record<string, unknown>;
/** Every transaction the YNAB service asked YNAB to create, whether sent one at a time or in bulk. */
function created(requests: RecordedRequest[]): Sent[] {
  return requests
    .filter((request) => request.method === "POST")
    .flatMap((request) => {
      const body = JSON.parse(request.body ?? "{}");
      return body.transactions ?? (body.transaction ? [body.transaction] : []);
    });
}
function pick(transaction: Sent, keys: string[]) {
  return Object.fromEntries(keys.filter((key) => key in transaction).map((key) => [key, transaction[key]]));
}
const importFields = ["account_id", "date", "amount", "import_id", "cleared", "approved"];
const ok = (reply: Reply) => reply.status >= 200 && reply.status < 300;

test("writes enabled", async (t) => {
  const ynabService = await startYnabService(t, true, ynabRoutes(standardAccounts));

  await t.test("each bank's /snapshot imports only that bank's new transactions", async () => {
    const reply = await socketRequest(ynabService.socketOf("bmo"), {
      path: "/snapshot",
      body: syncResultBody("bmo", bmoSync),
    });
    assert.ok(ok(reply), "status " + reply.status);
    assert.equal(isPreview(reply), false);
    const requests = ynabService.newRequests();
    assert.ok(requests.every((request) => request.headers.authorization === "Bearer fixture-ynab-token"));
    // The excluded card is skipped and the import already in YNAB (even deleted) is not resent.
    assert.deepEqual(
      created(requests).map((tx) => pick(tx, importFields)),
      [
        { account_id: "ynab-bmo-chequing", date: "2026-11-26", amount: 2500000, import_id: "YNAB:2500000:2026-11-26:1", cleared: "cleared", approved: false },
        { account_id: "ynab-bmo-chequing", date: "2026-11-18", amount: -45670, import_id: "YNAB:-45670:2026-11-18:2", cleared: "cleared", approved: false },
      ],
    );

    const rogers = await socketRequest(ynabService.socketOf("rogers-bank"), {
      path: "/snapshot",
      body: syncResultBody("rogers-bank", rogersSync),
    });
    assert.ok(ok(rogers), "status " + rogers.status);
    assert.deepEqual(
      created(ynabService.newRequests()).map((tx) => pick(tx, importFields)),
      [{ account_id: "ynab-rogers", date: "2026-11-24", amount: -61100, import_id: "YNAB:-61100:2026-11-24:1", cleared: "cleared", approved: false }],
    );
  });

  await t.test("a sync result on another bank's socket is refused before anything is written", async () => {
    const reply = await socketRequest(ynabService.socketOf("rogers-bank"), {
      path: "/snapshot",
      body: syncResultBody("bmo", bmoSync),
    });
    assert.equal(reply.status, 422);
    assert.deepEqual(created(ynabService.newRequests()), []);
  });

  await t.test("a bank without an account map is refused", async () => {
    const reply = await socketRequest(ynabService.socketOf("eq-bank"), {
      path: "/snapshot",
      body: syncResultBody("eq-bank", { kind: "posted", accounts: [] }),
    });
    assert.equal(reply.status, 422);
    assert.deepEqual(ynabService.newRequests(), []);
  });

  await t.test("a body that is not a sync result is refused", async () => {
    const reply = await socketRequest(ynabService.socketOf("bmo"), { path: "/snapshot", body: "{" });
    assert.equal(reply.status, 422);
    const shapeless = await socketRequest(ynabService.socketOf("bmo"), {
      path: "/snapshot",
      body: syncResultBody("bmo", { kind: "posted" }),
    });
    assert.equal(shapeless.status, 422);
    assert.deepEqual(created(ynabService.newRequests()), []);
  });

  await t.test("a pending transaction is created uncleared, unapproved and without an import ID", async () => {
    const reply = await socketRequest(ynabService.socketOf("purchase"), {
      path: "/pending",
      body: pendingBody({
        messageId: "<alert-1@bmo.example>",
        bank: "bmo",
        accountId: "ynab-bmo-chequing",
        date: "2026-11-25",
        amountMilliunits: -12340,
        descriptor: "TIM HORTONS #1234",
      }),
    });
    assert.ok(ok(reply), "status " + reply.status);
    assert.equal(JSON.parse(reply.body).accountName, "ynab-bmo-chequing");
    const [transaction, ...others] = created(ynabService.newRequests());
    assert.deepEqual(others, []);
    assert.ok(transaction);
    assert.deepEqual(pick(transaction, importFields), {
      account_id: "ynab-bmo-chequing",
      date: "2026-11-25",
      amount: -12340,
      cleared: "uncleared",
      approved: false,
    });
  });

  await t.test("unknown routes get 404", async () => {
    const replies = await Promise.all([
      socketRequest(ynabService.socketOf("bmo"), { method: "GET", path: "/snapshot" }),
      socketRequest(ynabService.socketOf("bmo"), { path: "/pending", body: "{}" }),
      socketRequest(ynabService.socketOf("bmo"), { path: "/other", body: "{}" }),
      socketRequest(ynabService.socketOf("purchase"), { path: "/snapshot", body: "{}" }),
    ]);
    assert.deepEqual(replies.map((reply) => reply.status), [404, 404, 404, 404]);
    assert.deepEqual(ynabService.newRequests(), []);
  });
});

test("writes disabled", async (t) => {
  const ynabService = await startYnabService(t, false, ynabRoutes(standardAccounts));

  await t.test("/snapshot checks the sync result against YNAB and replies preview without writing", async () => {
    const reply = await socketRequest(ynabService.socketOf("bmo"), {
      path: "/snapshot",
      body: syncResultBody("bmo", bmoSync),
    });
    assert.ok(ok(reply), "status " + reply.status);
    assert.equal(isPreview(reply), true);
    const requests = ynabService.newRequests();
    assert.ok(requests.length > 0);
    assert.ok(requests.every((request) => request.method === "GET"));
  });

  await t.test("a preview still refuses a sync result that doesn't match the account map", async () => {
    const reply = await socketRequest(ynabService.socketOf("rogers-bank"), {
      path: "/snapshot",
      body: syncResultBody("bmo", bmoSync),
    });
    assert.equal(reply.status, 422);
  });

  await t.test("/pending is refused with 422", async () => {
    const reply = await socketRequest(ynabService.socketOf("purchase"), {
      path: "/pending",
      body: pendingBody({
        messageId: "<alert-2@bmo.example>",
        bank: "bmo",
        accountId: "ynab-bmo-chequing",
        date: "2026-11-25",
        amountMilliunits: -12340,
      }),
    });
    assert.equal(reply.status, 422);
    assert.deepEqual(created(ynabService.newRequests()), []);
  });
});

test("requests on one socket run one after another, so a retry doesn't post the adjustment twice", async (t) => {
  // YNAB answers the first account read slowly; the second read already includes the adjustment.
  const slowThenAdjusted = [
    { delayMs: 400, json: { data: { accounts: [ynabAccount("ynab-tfsa", 500)], server_knowledge: 1 } } },
    { json: { data: { accounts: [ynabAccount("ynab-tfsa", 750)], server_knowledge: 2 } } },
  ];
  const ynabService = await startYnabService(t, true, ynabRoutes(slowThenAdjusted));
  const balances = syncResultBody("questrade", {
    kind: "balances",
    accounts: [{ id: questradeTfsa, balanceMilliunits: 750 }],
  });
  const send = () => socketRequest(ynabService.socketOf("questrade"), { path: "/snapshot", body: balances });
  const replies = await Promise.all([send(), send()]);
  assert.ok(replies.every(ok), replies.map((reply) => reply.status).join(","));

  const requests = ynabService.allRequests();
  const accountReads = requests.flatMap((request, index) =>
    request.method === "GET" && request.url === ynab + "/accounts" ? [index] : [],
  );
  const post = requests.findIndex((request) => request.method === "POST");
  assert.equal(accountReads.length, 2);
  assert.ok(post >= 0 && post < accountReads[1]!, "the second request waited for the first to finish");
  assert.deepEqual(
    created(requests).map((tx) => pick(tx, [...importFields, "payee_id"])),
    [{ account_id: "ynab-tfsa", date: today, amount: 250, cleared: "reconciled", approved: true, payee_id: "payee-adjust" }],
  );
});
