// TEMPORARY: runs a bank not yet ported to the Bank classes through its old live.ts readLive.
// Delete this file once every bank extends Bank or BrowserBank.
import type { Page } from "playwright";
import type { BankId } from "../shared/banks.ts";
import type { ReaderFlow } from "../sync/attempt.ts";
import type { Snapshot } from "../ynab/plan.ts";
import { Bank, type BankClass } from "./Bank.ts";
import { openTab, parkOnBlankPage, type Tab } from "./browser.ts";
import { ConnectionError } from "./connection-errors.ts";

// Marks the wrapped banks; it adds nothing to Bank.
export abstract class LegacyBankAdapter extends Bank {}

// The old live.ts of a website bank. NBDB also exports parkPage to keep its signed-in tab.
export type LegacyBrowserLive = {
  readLive(page: Page, ids: string[], flow: ReaderFlow): Promise<Snapshot>;
  parkPage?: (page: Page, signal: AbortSignal) => Promise<void>;
};

// The old live.ts of an API-only bank (Questrade).
export type LegacyApiLive = {
  readLive(ids: string[], flow: ReaderFlow): Promise<Snapshot>;
};

export function legacyBrowserBank(
  bank: BankId,
  live: LegacyBrowserLive,
): BankClass {
  return class extends LegacyBankAdapter {
    protected readonly bank = bank;

    async sync() {
      const tab = await openTab(this.flow.signal);
      const flow: ReaderFlow = {
        ...this.flow,
        connected: () => this.connected(),
      };
      try {
        const snapshot = await live.readLive(
          tab.page,
          [...this.expectedAccounts],
          flow,
        );
        this.flow.signal.throwIfAborted();
        try {
          await this.keep(tab);
        } catch {
          this.flow.signal.throwIfAborted();
          console.error(
            JSON.stringify({ event: "bank_browser_park_failed", bank }),
          );
        }
        return snapshot;
      } catch (error) {
        if (
          this.isConnected &&
          !this.flow.signal.aborted &&
          error instanceof ConnectionError &&
          (error.reason === "incomplete" || error.reason === "unavailable")
        ) {
          await this.keep(tab).catch(() => {});
        }
        throw error;
      } finally {
        await tab.release();
      }
    }

    private async keep(tab: Tab) {
      const park = live.parkPage ?? parkOnBlankPage;
      await park(tab.page, this.flow.signal);
      tab.keep();
    }
  };
}

export function legacyApiBank(bank: BankId, live: LegacyApiLive): BankClass {
  return class extends LegacyBankAdapter {
    protected readonly bank = bank;

    sync() {
      return live.readLive([...this.expectedAccounts], this.flow);
    }
  };
}
