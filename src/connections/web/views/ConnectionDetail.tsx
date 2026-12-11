// One bank: where its sync stands, the code or method prompt, and the actions that apply.
import { ArrowLeftIcon, CircleAlertIcon, CircleCheckIcon, ExternalLinkIcon, InfoIcon } from "lucide-react";
import type { BankId } from "../../../shared/banks";
import type { Command, Status } from "../../../shared/connection-status";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  canStart,
  heading,
  isActive,
  isAsking,
  isBusy,
  retryTime,
  startLabel,
  syncedAt,
} from "@/lib/model";
import { BankLogo, bankName, bankSites } from "./bank-meta";
import { CodeForm } from "./CodeForm";

const enter = "motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200";

export function ConnectionDetail({
  bank,
  state,
  online,
  opening,
  sent,
  onSend,
  onBack,
}: {
  bank: BankId;
  state: Status | undefined;
  online: boolean;
  opening: boolean;
  sent: boolean;
  onSend: (state: Status, type: Command["type"], answer?: string) => void;
  onBack?: () => void;
}) {
  const name = bankName(bank);
  return (
    <Card className="gap-5">
      <CardHeader className="flex items-center gap-3">
        {onBack && (
          <Button variant="ghost" size="icon" aria-label="Back to connections" onClick={onBack} className="-ml-2">
            <ArrowLeftIcon />
          </Button>
        )}
        <BankLogo bank={bank} />
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>
            <h2 className="truncate">{name}</h2>
          </CardTitle>
          {state?.source && isActive(state) ? (
            <CardDescription>
              {state.source === "owner" ? "Started by you" : "Started on schedule"}
            </CardDescription>
          ) : (
            syncedAt(state) && <CardDescription>Last synced {syncedAt(state)}</CardDescription>
          )}
        </div>
      </CardHeader>
      {!online || !state ? (
        <CardContent>
          <div role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
            {online ? (
              "This bank isn’t running. Start its container to sync it."
            ) : (
              <>
                <Spinner />
                Reconnecting to Bank Import
              </>
            )}
          </div>
        </CardContent>
      ) : (
        <Body
          bank={bank}
          state={state}
          opening={opening}
          sent={sent}
          onSend={onSend}
        />
      )}
    </Card>
  );
}

function Body({
  bank,
  state,
  opening,
  sent,
  onSend,
}: {
  bank: BankId;
  state: Status;
  opening: boolean;
  sent: boolean;
  onSend: (state: Status, type: Command["type"], answer?: string) => void;
}) {
  const name = bankName(bank);
  const busy = opening || isBusy(state) || (sent && state.phase === "idle");
  const resting = !busy && !isAsking(state);
  const startable = resting && canStart(bank, state);
  // A bank that asked to wait keeps its button, disabled until the time it gave.
  const waitUntil = resting && canStart(bank, state, 0) ? retryTime(state) : undefined;
  const cancelable = (busy || isAsking(state)) && !state.connected && !opening;
  return (
    <>
      <CardContent key={opening ? "opening" : state.phase} className={"flex flex-col gap-4 " + enter}>
        <h3 className="text-xl font-semibold tracking-tight">{heading(state, opening)}</h3>
        {busy && (
          <div role="status" aria-live="polite" className="flex items-center gap-3">
            <Spinner className="text-muted-foreground" />
            <span key={state.message} className={"text-sm motion-safe:slide-in-from-bottom-1 " + enter}>
              {opening ? "Starting" : state.message || "Starting"}
            </span>
          </div>
        )}
        {state.phase === "choose" && (
          <>
            <p className="text-sm text-muted-foreground">{state.message}</p>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {state.options.map((option) => (
                <Button
                  key={option}
                  variant="outline"
                  disabled={sent}
                  onClick={() => onSend(state, "submit", option)}
                >
                  {option}
                </Button>
              ))}
            </div>
          </>
        )}
        {state.phase === "code" && (
          <CodeForm
            key={state.attempt + state.revision}
            digits={state.digits}
            prompt={state.message}
            disabled={sent}
            onSubmit={(code) => onSend(state, "submit", code)}
            onCancel={state.connected ? undefined : () => onSend(state, "cancel")}
          />
        )}
        {resting && !opening && state.phase !== "idle" && state.message && (
          <Outcome state={state} />
        )}
      </CardContent>
      {(startable || waitUntil || state.problem === "blocked" || (cancelable && state.phase !== "code")) && (
        <CardFooter className="flex flex-wrap gap-2">
          {resting && !opening && (startable || waitUntil) && (
            <StartButton
              label={startLabel(state)}
              waitUntil={waitUntil}
              disabled={sent}
              onClick={() => onSend(state, "start")}
            />
          )}
          {resting && !opening && state.problem === "blocked" && (
            <Button variant="outline" asChild>
              <a href={bankSites[bank]} target="_blank" rel="noreferrer">
                Open {name}
                <ExternalLinkIcon aria-hidden="true" />
              </a>
            </Button>
          )}
          {cancelable && state.phase !== "code" && (
            <Button variant="outline" disabled={sent} onClick={() => onSend(state, "cancel")}>
              Cancel
            </Button>
          )}
        </CardFooter>
      )}
    </>
  );
}

function Outcome({ state }: { state: Status }) {
  if (state.phase === "done") {
    return (
      <Alert>
        <CircleCheckIcon aria-hidden="true" />
        <AlertDescription>{state.message}</AlertDescription>
      </Alert>
    );
  }
  if (state.phase === "failed") {
    return (
      <Alert variant="destructive">
        <CircleAlertIcon aria-hidden="true" />
        <AlertDescription>{state.message}</AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert>
      <InfoIcon aria-hidden="true" />
      <AlertDescription>{state.message}</AlertDescription>
    </Alert>
  );
}

function StartButton({
  label,
  waitUntil,
  disabled,
  onClick,
}: {
  label: string;
  waitUntil?: string;
  disabled: boolean;
  onClick: () => void;
}) {
  if (!waitUntil) {
    return (
      <Button disabled={disabled} onClick={onClick}>
        {label}
      </Button>
    );
  }
  // A disabled button gets no pointer events, so the tooltip sits on a focusable wrapper.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="rounded-md">
          <Button disabled>{label}</Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>The bank asked to wait. Sync again after {waitUntil}.</TooltipContent>
    </Tooltip>
  );
}
