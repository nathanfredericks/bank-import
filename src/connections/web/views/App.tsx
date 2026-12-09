// The whole page, from data passed in. ConnectionsPage feeds it live data; the preview feeds fixtures.
import { MousePointerClickIcon } from "lucide-react";
import type { BankId } from "../../../shared/banks";
import type { Command, Status } from "../../../shared/connection-status";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  defaultBank,
  isActive,
  refreshable,
  type Pending,
  type Statuses,
} from "@/lib/model";
import { useMedia } from "@/lib/use-media";
import { AppHeader } from "./AppHeader";
import { ConnectionDetail } from "./ConnectionDetail";
import { ConnectionList } from "./ConnectionList";
import { LiveViewCard, LiveViewCollapsible, type ScreenSource } from "./LiveView";

export type AppProps = {
  states: Statuses;
  online: boolean;
  bank?: BankId;
  pending?: Pending;
  screen: (bank: BankId) => ScreenSource | undefined;
  onSend: (state: Status, type: Command["type"], answer?: string) => void;
  onRefreshAll: (banks: BankId[]) => void;
  onBack: () => void;
};

export function App(props: AppProps) {
  const { states, online, bank, pending, screen, onSend, onRefreshAll, onBack } = props;
  const wide = useMedia("(min-width: 64rem)");
  const extraWide = useMedia("(min-width: 80rem)");
  const shown = bank ?? (wide ? defaultBank(states) : undefined);
  const sent = Boolean(pending);
  const toRefresh = refreshable(states);

  const list = (
    <div className="flex flex-col gap-6">
      <ConnectionList
        states={states}
        online={online}
        selected={wide ? shown : undefined}
        locked={sent}
        onStart={(id) => {
          const state = states[id];
          if (!state) return;
          location.hash = id;
          onSend(state, "start");
        }}
      />
    </div>
  );

  function detail(id: BankId) {
    const state = states[id];
    const opening = pending?.bank === id && pending.type === "start";
    const source = isActive(state) || opening ? screen(id) : undefined;
    const card = (
      <ConnectionDetail
        bank={id}
        state={state}
        online={online}
        opening={opening}
        sent={sent}
        onSend={onSend}
        onBack={wide ? undefined : onBack}
      />
    );
    if (source && extraWide) {
      return (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] items-start gap-6">
          {card}
          <LiveViewCard source={source} />
        </div>
      );
    }
    return (
      <div className="flex max-w-2xl flex-col gap-4">
        {card}
        {source && <LiveViewCollapsible source={source} />}
      </div>
    );
  }

  return (
    <TooltipProvider>
      <div className="min-h-dvh bg-muted/40 dark:bg-background">
        <AppHeader
          online={online}
          refreshCount={toRefresh.length}
          onRefreshAll={() => onRefreshAll(toRefresh)}
        />
        <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:py-8">
          {wide ? (
            <div className="grid grid-cols-[22rem_minmax(0,1fr)] items-start gap-6">
              {list}
              {shown ? (
                detail(shown)
              ) : (
                <Empty className="rounded-xl border border-dashed bg-background">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <MousePointerClickIcon />
                    </EmptyMedia>
                    <EmptyTitle>Everything’s quiet</EmptyTitle>
                    <EmptyDescription>
                      Choose a bank to see its last import or start a new one.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </div>
          ) : shown ? (
            <div className="mx-auto max-w-xl">{detail(shown)}</div>
          ) : (
            <div className="mx-auto max-w-xl">{list}</div>
          )}
        </main>
      </div>
    </TooltipProvider>
  );
}
