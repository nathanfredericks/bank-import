// Each bank's logo and sign-in address.
import type { BankId } from "../../../shared/banks";
import { bankLabels } from "../../../shared/banks";
import { cn } from "@/lib/utils";
import amex from "../logos/amex.png";
import bmo from "../logos/bmo.png";
import eq from "../logos/eq.png";
import nbdb from "../logos/nbdb.png";
import questrade from "../logos/questrade.png";
import rogers from "../logos/rogers.png";
import tangerine from "../logos/tangerine.png";

const logos: Record<BankId, string> = {
  bmo,
  "rogers-bank": rogers,
  "eq-bank": eq,
  nbdb,
  questrade,
  tangerine,
  amex,
};

export const bankSites: Record<BankId, string> = {
  bmo: "https://www1.bmo.com/banking/digital/login",
  "rogers-bank": "https://selfserve.rogersbank.com/home",
  "eq-bank": "https://secure.eqbank.ca/dashboard",
  nbdb: "https://client.bnc.ca/nbdb/login",
  questrade: "https://login.questrade.com",
  tangerine: "https://www.tangerine.ca/app/#/login/login-id?locale=en_CA",
  amex: "https://www.americanexpress.com/en-ca/account/login",
};

export function BankLogo({ bank, className }: { bank: BankId; className?: string }) {
  return (
    <img
      src={logos[bank]}
      alt=""
      width={40}
      height={40}
      className={cn("size-10 shrink-0 rounded-md border bg-white object-contain", className)}
    />
  );
}

export function bankName(bank: BankId) {
  return bankLabels[bank];
}
