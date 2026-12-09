// The list of connections: logo, name and one status line per bank. Each row opens the bank;
// banks the owner starts also get an Import button on the row.
import { bankIds, type BankId } from "../../../shared/banks";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import {
  canStart,
  isBusy,
  rowStatus,
  startsManually,
  type Statuses,
  type Tone,
} from "@/lib/model";
import { cn } from "@/lib/utils";
import { BankLogo, bankName } from "./bank-meta";

const toneText: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  busy: "text-muted-foreground",
  attention: "text-amber-700 dark:text-amber-400",
  problem: "text-destructive",
  good: "text-emerald-700 dark:text-emerald-400",
};

export function ConnectionList({
  states,
  online,
  selected,
  locked,
  onStart,
}: {
  states: Statuses;
  online: boolean;
  selected?: BankId;
  locked: boolean;
  onStart: (bank: BankId) => void;
}) {
  return (
    <Card className="gap-2">
      <CardHeader>
        <CardTitle>
          <h2>Connections</h2>
        </CardTitle>
        <CardDescription>Your banks and where each import stands.</CardDescription>
      </CardHeader>
      <CardContent className="px-3">
        <ItemGroup aria-label="Bank connections" className="gap-1">
          {bankIds.map((id) => {
            const state = states[id];
            const status = rowStatus(id, state, online);
            const showImport =
              startsManually(id, state) && canStart(id, state) && state?.phase !== "failed";
            return (
              <Item
                key={id}
                role="listitem"
                size="sm"
                className={cn(
                  "relative hover:bg-accent/50",
                  selected === id && "bg-accent",
                )}
              >
                <ItemMedia>
                  <BankLogo bank={id} className="size-9" />
                </ItemMedia>
                <ItemContent className="min-w-0">
                  <ItemTitle>
                    <a
                      href={"#" + id}
                      aria-current={selected === id ? "page" : undefined}
                      className="outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50"
                    >
                      {bankName(id)}
                    </a>
                  </ItemTitle>
                  <ItemDescription
                    key={status.text}
                    className={cn(
                      "truncate motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300",
                      toneText[status.tone],
                    )}
                  >
                    {status.text}
                  </ItemDescription>
                </ItemContent>
                {(isBusy(state) || showImport) && (
                  <ItemActions className="relative z-10">
                    {isBusy(state) && <Spinner className="text-muted-foreground" />}
                    {showImport && state && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!online || locked}
                        onClick={() => onStart(id)}
                      >
                        Import
                      </Button>
                    )}
                  </ItemActions>
                )}
              </Item>
            );
          })}
        </ItemGroup>
      </CardContent>
    </Card>
  );
}
