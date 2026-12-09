// A view-only picture of the bank browser's screen while a sync runs. The source draws into the
// canvas (see lib/screen.ts); a skeleton holds the space until the first frame arrives.
import { useEffect, useRef, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { AspectRatio } from "@/components/ui/aspect-ratio";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// Draws frames into the canvas until the returned function is called.
export type ScreenSource = (
  canvas: HTMLCanvasElement,
  firstFrame: () => void,
) => () => void;

function Screen({ source }: { source: ScreenSource }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!canvas.current) return;
    setShown(false);
    return source(canvas.current, () => setShown(true));
  }, [source]);
  return (
    <AspectRatio ratio={4 / 3} className="overflow-hidden rounded-md border bg-muted">
      {!shown && <Skeleton className="absolute inset-0 rounded-none" />}
      <canvas
        ref={canvas}
        width={1280}
        height={960}
        role="img"
        aria-label="Live view of the bank browser"
        className={cn(
          "absolute inset-0 size-full object-contain",
          shown ? "opacity-100 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300" : "opacity-0",
        )}
      />
    </AspectRatio>
  );
}

// Beside the detail on wide screens.
export function LiveViewCard({ source }: { source: ScreenSource }) {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle>
          <h3>Browser</h3>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Screen source={source} />
      </CardContent>
    </Card>
  );
}

// Below the detail on narrower screens, folded until opened.
export function LiveViewCollapsible({ source }: { source: ScreenSource }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-xl border">
      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          className="h-auto w-full justify-between rounded-xl px-4 py-3 text-left"
        >
          <span className="font-medium">Browser</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("transition-transform duration-200", open && "rotate-180")}
          />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden px-4 pb-4 motion-safe:data-[state=closed]:animate-collapsible-up motion-safe:data-[state=open]:animate-collapsible-down">
        {open && <Screen source={source} />}
      </CollapsibleContent>
    </Collapsible>
  );
}
