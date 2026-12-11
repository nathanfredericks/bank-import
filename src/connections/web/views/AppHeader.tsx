// The top bar: the app name, whether the page is connected, and Sync all.
import { LandmarkIcon, RefreshCwIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export function AppHeader({
  online,
  syncCount,
  onSyncAll,
}: {
  online: boolean;
  syncCount: number;
  onSyncAll: () => void;
}) {
  return (
    <header className="sticky top-0 z-20 border-b bg-background/90 backdrop-blur supports-[backdrop-filter]:bg-background/70">
      <div className="mx-auto flex h-14 max-w-7xl items-center gap-3 px-4 sm:px-6">
        <LandmarkIcon aria-hidden="true" className="size-5" />
        <h1 className="font-semibold tracking-tight">Bank Import</h1>
        {!online && (
          <Badge variant="outline" className="ml-1 gap-1.5" role="status">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />
            Reconnecting
          </Badge>
        )}
        <div className="ml-auto">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                disabled={!online || syncCount === 0}
                onClick={onSyncAll}
              >
                <RefreshCwIcon aria-hidden="true" />
                <span>Sync all</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {syncCount === 0
                ? "Nothing to sync right now"
                : `Syncs ${syncCount === 1 ? "1 bank" : syncCount + " banks"}, one at a time`}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
    </header>
  );
}
