// Plans Actual changes from stable bank IDs and confirms synced rows before acknowledging them.
import { join } from "node:path";
import { v5 as uuid } from "uuid";
import { halifaxDate } from "../shared/dates.ts";
import { writeJson } from "../shared/state.ts";
import type { BankId } from "../shared/banks.ts";
import type { PendingReply, PendingTransaction, SyncResult } from "../shared/sync-result.ts";
import { cleanMerchant, matchPayees, payeeCandidates } from "../ynab/payee-matching.ts";
import type { ActualAccount, ActualClient, ActualPayee, ActualTransaction, TransactionInput } from "./client.ts";
import type { ActualConfig } from "./config.ts";

const namespace = "4404a43e-8fbd-4b83-a7a4-09d69963b7b5";
const dayMs = 86_400_000;
const legacyPendingTag = /(?<!\S)#bank-import-pending(?!\S)/;

function pendingImportId(id: string) {
  return "bank-import:pending:" + id;
}

export function toCents(milliunits: number) {
  return Math.sign(milliunits) * Math.floor((Math.abs(milliunits) + 5) / 10) || 0;
}

function transactionId(...parts: string[]) {
  return uuid(JSON.stringify(parts), namespace);
}

type Action = {
  kind: "add" | "update";
  accountId: string;
  fields: TransactionInput;
  merchant?: string;
  previous?: ActualTransaction;
};

type Posted = Extract<SyncResult, { kind: "posted" }>["accounts"][number]["transactions"][number];

type HeldPosted = { accountId: string; incoming: Posted; candidateIds: string[] };

function postedCandidates(rows: Posted[], seen: Set<string>, cutoffDate?: string) {
  const pending: Posted[] = [];
  for (const row of rows) {
    if (seen.has(row.importId) || (cutoffDate && row.date <= cutoffDate)) continue;
    seen.add(row.importId);
    pending.push(row);
  }
  return pending;
}

function isPending(row: ActualTransaction) {
  return !row.tombstone && !row.cleared && !row.reconciled && !row.is_parent
    && !row.is_child && !row.transfer_id && (row.imported_id === pendingImportId(row.id)
      || legacyPendingTag.test(row.notes ?? ""));
}

function legacyNotesUpdate(row: ActualTransaction) {
  if (row.imported_id === pendingImportId(row.id) || !row.notes) return {};
  const notes = row.notes.split("\n").flatMap(line => {
    if (!legacyPendingTag.test(line)) return [line];
    const cleaned = line.replaceAll(new RegExp(legacyPendingTag, "g"), "").trim();
    return cleaned ? [cleaned] : [];
  }).join("\n");
  return { notes: notes || null };
}

function merchantKey(value: string) {
  return cleanMerchant(value).normalize("NFKC").toLocaleLowerCase("en-CA")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function isCandidate(source: Posted, pending: ActualTransaction, payees: Map<string, string>) {
  if (pending.amount !== toCents(source.amountMilliunits)) return false;
  const days = Math.abs(Date.parse(source.date) - Date.parse(pending.date)) / dayMs;
  const merchant = pending.imported_payee || (pending.payee ? payees.get(pending.payee) : null);
  if (!merchant) return days === 0;
  return days <= 7 && merchantKey(merchant) === merchantKey(source.description);
}

function planPosted(
  accountId: string,
  posted: Posted[],
  existing: ActualTransaction[],
  payees: Map<string, string>,
) {
  const pending = existing.filter(isPending);
  const matches = new Map(posted.map(source =>
    [source.importId, pending.filter(row => isCandidate(source, row, payees))]));
  const actions: Action[] = [];
  const held: HeldPosted[] = [];
  for (const source of posted) {
    const candidates = matches.get(source.importId) ?? [];
    const [candidate] = candidates;
    if (candidate && (candidates.length !== 1 ||
      posted.some(other => other !== source && matches.get(other.importId)?.includes(candidate)))) {
      held.push({ accountId, incoming: source, candidateIds: candidates.map(row => row.id) });
      continue;
    }
    const date = source.date;
    const amount = toCents(source.amountMilliunits);
    const imported_id = source.importId;
    if (candidate) {
      actions.push({
        kind: "update", accountId, previous: candidate,
        fields: {
          id: candidate.id, date, amount, imported_id, imported_payee: source.description,
          cleared: true, reconciled: false, ...legacyNotesUpdate(candidate),
        },
      });
      continue;
    }

    const possibleDuplicates = existing.filter(row => !row.tombstone && !row.imported_id
      && !row.is_parent && !row.is_child && !row.transfer_id && row.date === date
      && Boolean(row.payee || row.imported_payee) && isCandidate(source, row, payees));
    if (possibleDuplicates.length) {
      held.push({ accountId, incoming: source, candidateIds: possibleDuplicates.map(row => row.id) });
      continue;
    }
    actions.push({
      kind: "add", accountId, merchant: source.description,
      fields: {
        id: transactionId("posted", accountId, imported_id), date, amount, imported_id,
        imported_payee: source.description, cleared: true, reconciled: false,
      },
    });
  }
  return { actions, held };
}

function accountMappings(
  accounts: { id: string }[],
  config: ActualConfig,
  bank: BankId,
  targets: Map<string, ActualAccount>,
) {
  const settings = config.banks[bank];
  if (!settings) throw new Error("No Actual account map for " + bank);
  if (accounts.length !== Object.keys(settings.accountMap).length ||
      new Set(accounts.map(account => account.id)).size !== accounts.length) {
    throw new Error("Sync result must contain every expected bank account exactly once");
  }

  const matches = new Map<string, { sourceId: string; target: ActualAccount }>();
  for (const { id } of accounts) {
    const sourceId = settings.accountMap[id];
    if (sourceId === null) continue;
    const target = sourceId && targets.get(config.sourceToActual[sourceId] ?? "");
    if (!sourceId || !target || target.closed) {
      throw new Error("A bank account must map to an open Actual account");
    }
    matches.set(id, { sourceId, target });
  }

  return { matches, cutoffDate: settings.cutoffDate };
}

async function resolvePayees(client: ActualClient, config: ActualConfig, actions: Action[], available: ActualPayee[]) {
  const merchants = [...new Set(actions.flatMap(action => action.merchant ?? []))];
  if (merchants.length === 0) return;
  const candidates = payeeCandidates(available.map(payee => ({
    ...payee, deleted: false, transfer_account_id: payee.transfer_acct ?? null,
  })), config.adjustmentPayeeId);
  const names = config.model
    ? await matchPayees(config.model, merchants, candidates, config.paymentProcessors)
    : new Map<string, string>();
  const byName = new Map(available.filter(x => !x.transfer_acct && x.id !== config.adjustmentPayeeId)
    .map(x => [x.name.toLowerCase(), x.id]));
  for (const action of actions) {
    if (!action.merchant) continue;
    const name = (names.get(action.merchant) ?? action.merchant).slice(0, 200);
    const key = name.toLowerCase();
    let id = byName.get(key);
    if (!id) {
      id = await client.createPayee(name);
      byName.set(key, id);
    }
    action.fields.payee = id;
  }
}

async function apply(client: ActualClient, journalDir: string, actions: Action[]) {
  if (!actions.length) return;
  const accounts = Map.groupBy(actions, action => action.accountId);
  const path = join(journalDir, transactionId("batch", ...actions.map(action => action.fields.id)) + ".json");
  writeJson(path, { state: "planned", actions });
  for (const [accountId, group] of accounts) {
    const additions = group.filter(action => action.kind === "add").map(action => action.fields);
    if (additions.length) await client.add(accountId, additions);
    for (const action of group) {
      if (action.kind === "update") {
        const { id, ...fields } = action.fields;
        await client.update(id, fields);
      }
    }
  }
  await client.sync();
  for (const [accountId, group] of accounts) {
    const readback = new Map((await client.transactions(accountId)).map(row => [row.id, row]));
    for (const { fields } of group) {
      const saved = readback.get(fields.id);
      if (!saved || saved.tombstone || saved.amount !== fields.amount || saved.date !== fields.date ||
          (saved.imported_id ?? null) !== (fields.imported_id ?? null) ||
          saved.cleared !== fields.cleared || saved.reconciled !== fields.reconciled) {
        throw new Error("Actual sync did not confirm every requested ledger change");
      }
    }
  }
  writeJson(path, { state: "confirmed", actions });
}

export function actualWriter(config: ActualConfig, client: ActualClient) {
  return {
    writeEnabled: config.writeEnabled,
    async import(bank: BankId, data: SyncResult) {
      await client.sync();
      const accountList = new Map((await client.accounts()).map(account => [account.id, account]));
      const { matches, cutoffDate } = accountMappings(data.accounts, config, bank, accountList);
      const payees = await client.payees();
      const payeeNames = new Map(payees.map(payee => [payee.id, payee.name]));
      const actions: Action[] = [];
      const held: HeldPosted[] = [];
      if (data.kind === "posted") {
        for (const account of data.accounts) {
          const mapping = matches.get(account.id);
          if (!mapping) continue;
          const accountId = mapping.target.id;
          const existing = await client.transactions(accountId);
          const seen = new Set([
            ...(config.suppressed[mapping.sourceId] ?? []),
            ...existing.flatMap(row => row.imported_id ?? []),
          ]);
          const incoming = postedCandidates(account.transactions, seen, cutoffDate);
          const result = planPosted(accountId, incoming, existing, payeeNames);
          actions.push(...result.actions);
          held.push(...result.held);
        }
      } else {
        const adjustment = payees.find(row => row.id === config.adjustmentPayeeId && !row.transfer_acct);
        if (!adjustment) throw new Error("Invalid Actual balance adjustment payee");
        for (const account of data.accounts) {
          const mapping = matches.get(account.id);
          if (!mapping) continue;
          const target = mapping.target;
          if (!target.offbudget) throw new Error("Balance snapshots require an off-budget Actual account");
          const rows = await client.transactions(target.id);
          const balance = rows.filter(row => !row.tombstone && !row.is_child).reduce((total, row) => total + row.amount, 0);
          const amount = toCents(account.balanceMilliunits) - balance;
          if (amount === 0) continue;
          const date = halifaxDate();
          const last = rows.filter(row => !row.tombstone).map(row => row.id).sort();
          const id = transactionId("balance", target.id, date, String(balance), String(amount), ...last);
          actions.push({
            kind: "add", accountId: target.id,
            fields: {
              id, date, amount, payee: adjustment.id, imported_id: "bank-import:balance:" + id,
              cleared: true, reconciled: true,
            },
          });
        }
      }
      if (!config.writeEnabled) {
        writeJson(join(config.journalDir, "preview-" + bank + ".json"), {
          capturedAt: new Date().toISOString(),
          bank,
          actions,
          held,
        });
      }
      console.info(JSON.stringify({
        bank,
        mode: config.writeEnabled ? "actual" : "preview",
        proposed: actions.length,
        held: held.length,
      }));
      if (config.writeEnabled) {
        await resolvePayees(client, config, actions, payees);
        await apply(client, config.journalDir, actions);
      }
      if (held.length) {
        throw new Error("Bank imports need review for " + held.length + " ambiguous transaction(s)");
      }
    },
    async pending(pending: PendingTransaction): Promise<PendingReply> {
      if (!config.writeEnabled) throw new Error("Actual writes are disabled");
      const settings = config.banks[pending.bank];
      const targetId = config.sourceToActual[pending.accountId];
      if (!targetId || !Object.values(settings?.accountMap ?? {}).includes(pending.accountId)) {
        throw new Error("Purchase alert is not mapped to Actual");
      }
      await client.sync();
      const account = (await client.accounts()).find(x => x.id === targetId && !x.closed);
      if (!account) throw new Error("Purchase alert account is not open in Actual");
      const id = transactionId("email", targetId, pending.messageId);
      const existing = (await client.transactions(targetId)).find(x => x.id === id);
      const payees = await client.payees();
      if (existing) {
        return {
          accountName: account.name,
          payeeName: payees.find(x => x.id === existing.payee)?.name ?? null,
          alreadyRecorded: true,
        };
      }
      const action: Action = {
        kind: "add", accountId: targetId, merchant: pending.merchant,
        fields: {
          id, date: pending.date, amount: toCents(pending.amountMilliunits), imported_id: pendingImportId(id),
          imported_payee: pending.merchant ?? null,
          cleared: false, reconciled: false,
        },
      };
      await resolvePayees(client, config, [action], payees);
      await apply(client, config.journalDir, [action]);
      const name = action.fields.payee && (await client.payees()).find(x => x.id === action.fields.payee)?.name;
      return { accountName: account.name, payeeName: name || null };
    },
  };
}

