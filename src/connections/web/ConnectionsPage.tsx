// The connections page: each connection's status, MFA method and code prompts, and Start buttons.
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import {
  Alert,
  AppBar,
  Box,
  Button,
  CircularProgress,
  Container,
  CssBaseline,
  IconButton,
  Paper,
  Stack,
  TextField,
  Toolbar,
  Tooltip,
  Typography,
  useMediaQuery,
} from "@mui/material";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  bankIds,
  bankLabels,
  manualStartBanks,
  noStartButtonBanks,
  type BankId,
} from "../../shared/banks";
import {
  codePattern,
  type Command,
  type Status,
} from "../../shared/connection-status";
import { bankSites, ConnectionList, Icon } from "./ConnectionList";
import {
  PendingTransactionIssues,
  type PendingTransactionStatus,
} from "./PendingTransactionIssues";

function selectedBank() {
  return bankIds.find((id) => "#" + id === location.hash);
}
function rowText(id: BankId, state: Status | undefined, online: boolean) {
  if (!state) {
    return {
      status: online ? "Connection unavailable" : "Connecting",
      action: "",
      start: false,
    };
  }
  const { phase } = state;
  if (phase === "done" || phase === "idle" || phase === "canceled") {
    const manual = manualStartBanks.includes(id);
    const hasButton =
      manual || (phase !== "done" && !noStartButtonBanks.includes(id));
    return {
      status: id !== "eq-bank" && phase === "done" ? "Connected" : "",
      action: hasButton ? (manual ? "Import" : "Reauthorize") : "",
      start: hasButton,
    };
  }
  if (phase === "failed" || phase === "expired") {
    return {
      status: phase === "expired" ? "Session timed out" : "Import paused",
      action: "View issue",
      start: false,
    };
  }
  if (phase === "code" || phase === "choose") {
    return { status: "Verification needed", action: "Continue", start: false };
  }
  return {
    status: state.connected ? "Importing" : "Connecting",
    action: "View progress",
    start: false,
  };
}

const phaseHeadings: Partial<Record<Status["phase"], string>> = {
  expired: "Session timed out",
  failed: "Import didn’t finish",
  canceled: "Canceled",
};

function headingFor(state: Status | undefined, opening: boolean) {
  if (state?.phase === "choose") return "How would you like to get your code?";
  if (state?.phase === "code") {
    const method = state.method.toLowerCase();
    if (method.includes("email")) return "Check your email";
    return method.includes("app")
      ? "Check the banking app"
      : "Check your phone";
  }
  if (opening) return "Connecting";
  if (state?.phase === "working" || state?.phase === "fetching") {
    return state.connected ? "Importing" : "Connecting";
  }
  if (state?.phase === "done") {
    return state.preview ? "Preview complete" : "Import complete";
  }
  return (state && phaseHeadings[state.phase]) ?? "Connecting";
}

function ConnectionsPage() {
  const [bank, select] = useState<BankId | undefined>(selectedBank);
  const [states, setStates] = useState<Partial<Record<BankId, Status>>>({});
  const [pendingStatus, setPendingStatus] = useState<PendingTransactionStatus>();
  const [online, setOnline] = useState(false);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState<{
    bank: BankId;
    revision: number;
    type: Command["type"];
  }>();
  const sent = Boolean(pending);
  const [, refreshTime] = useState(0);
  const ws = useRef<WebSocket | undefined>(undefined);
  const compact = useMediaQuery("(max-width:680px)");
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    function connect() {
      clearTimeout(timer);
      ws.current?.close();
      const url = new URL("/live", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const link = new WebSocket(url);
      ws.current = link;
      link.onmessage = (event) => {
        if (stopped || ws.current !== link) return;
        // The connections server sends each bank's status plus the purchase-mail status.
        const message: Partial<Record<BankId, Status>> & {
          purchase?: PendingTransactionStatus;
        } = JSON.parse(event.data);
        setPendingStatus(message.purchase);
        setStates(message);
        setOnline(true);
        setPending((p) =>
          p && message[p.bank]?.revision === p.revision ? p : undefined,
        );
      };
      link.onclose = () => {
        if (stopped || ws.current !== link) return;
        setOnline(false);
        setPending(undefined);
        timer = setTimeout(connect, 1500);
      };
      link.onerror = () => link.close();
    }
    const hash = () => {
      select(selectedBank());
      setValue("");
    };
    function resume() {
      if (document.visibilityState === "visible") connect();
    }
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    window.addEventListener("hashchange", hash);
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ws.current?.close();
      window.removeEventListener("hashchange", hash);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, []);
  const state = bank ? states[bank] : undefined;
  useEffect(() => {
    setValue("");
  }, [bank, state?.attempt, state?.revision]);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => ws.current?.close(), 8_000);
    return () => clearTimeout(timer);
  }, [pending]);
  useEffect(() => {
    if (!state?.retryAt || state.retryAt <= Date.now()) return;
    const timer = setTimeout(
      () => refreshTime((t) => t + 1),
      state.retryAt - Date.now() + 1,
    );
    return () => clearTimeout(timer);
  }, [state?.retryAt]);
  function send(s: Status, type: Command["type"], answer?: string) {
    if (sent || ws.current?.readyState !== WebSocket.OPEN) return;
    ws.current.send(
      JSON.stringify({
        bank: s.bank,
        command: {
          type,
          attempt: s.attempt,
          revision: s.revision,
          value: answer,
        },
      }),
    );
    setPending({ bank: s.bank, revision: s.revision, type });
    setValue("");
  }
  function open(id: BankId) {
    location.hash = id;
  }
  function back() {
    history.replaceState(null, "", location.pathname);
    select(undefined);
    setValue("");
  }
  const rows = bankIds.map((id) => {
    const s = states[id];
    const { status, action, start } = rowText(id, s, online);
    return {
      bank: bankLabels[id],
      status,
      button: action && s && (
        <Button
          disabled={!online || sent}
          variant={id === "eq-bank" ? "contained" : "outlined"}
          onClick={() => {
            open(id);
            if (start) send(s, "start");
          }}
        >
          {action}
        </Button>
      ),
    };
  });
  const opening = bank === pending?.bank && pending?.type === "start";
  const busy =
    opening || state?.phase === "working" || state?.phase === "fetching";
  const form = state?.phase === "code";
  // After a finished import, the owner can run these again without reauthorizing.
  const importAgain =
    bank !== undefined && bank !== "eq-bank" && manualStartBanks.includes(bank);
  const heading = headingFor(state, opening);
  return (
    <>
      <CssBaseline />
      <AppBar position="static">
        <Container maxWidth="md">
          <Toolbar disableGutters>
            {bank && (
              <Tooltip title="Back">
                <IconButton
                  edge="start"
                  color="inherit"
                  aria-label="Back"
                  onClick={back}
                  sx={{ mr: 1 }}
                >
                  <ArrowBackIcon />
                </IconButton>
              </Tooltip>
            )}
            <Typography component="h1" variant="h6">
              Bank Import
            </Typography>
          </Toolbar>
        </Container>
      </AppBar>
      <Container maxWidth="md" sx={{ py: { xs: 2, sm: 5 } }}>
        <Box
          component="main"
          sx={{ mx: "auto", maxWidth: bank ? 520 : "100%" }}
        >
          <Paper variant="outlined" sx={{ p: compact ? 2 : 4 }}>
            <Stack spacing={2.5}>
              {!bank ? (
                <>
                  <ConnectionList rows={rows} compact={compact} />
                  <PendingTransactionIssues status={pendingStatus} />
                </>
              ) : (
                <>
                  <Stack
                    direction="row"
                    spacing={1.5}
                    sx={{ alignItems: "center" }}
                  >
                    <Icon bank={bankLabels[bank]} />
                    <Typography>{bankLabels[bank]}</Typography>
                  </Stack>
                  {!online || !state ? (
                    <Alert severity="info">
                      Waiting for Bank Import to connect.
                    </Alert>
                  ) : (
                    <>
                      <Typography component="h2" variant="h5">
                        {heading}
                      </Typography>
                      {(busy || (sent && state.phase === "idle")) && (
                        <Stack
                          direction="row"
                          spacing={1.5}
                          sx={{ alignItems: "center" }}
                        >
                          <CircularProgress
                            size={24}
                            disableShrink
                            enableTrackSlot
                            aria-label="In progress"
                          />
                          <Typography role="status">
                            {opening
                              ? "Opening your connection"
                              : state.message || "Opening your connection"}
                          </Typography>
                        </Stack>
                      )}
                      {state.phase === "fetching" && (
                        <Typography>
                          You’re connected. Your import will keep running if you
                          close this page.
                        </Typography>
                      )}
                      {(form || state.phase === "choose") && (
                        <Typography variant="body2">
                          If you leave, choose Continue under {bankLabels[bank]}{" "}
                          to pick up here while the session is open.
                        </Typography>
                      )}
                      {state.phase === "choose" &&
                        state.options.map((m) => (
                          <Button
                            key={m}
                            disabled={sent}
                            variant="outlined"
                            onClick={() => send(state, "submit", m)}
                          >
                            {m}
                          </Button>
                        ))}
                      {form && (
                        <Stack
                          component="form"
                          spacing={2}
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (codePattern.test(value.trim()))
                              send(state, "submit", value.trim());
                          }}
                        >
                          <Typography>{state.message}</Typography>
                          <TextField
                            label="Verification code"
                            autoComplete="one-time-code"
                            value={value}
                            onChange={(e) => setValue(e.target.value)}
                            slotProps={{ htmlInput: { maxLength: 16 } }}
                          />
                          <Button
                            disabled={
                              sent || !codePattern.test(value.trim())
                            }
                            variant="contained"
                            type="submit"
                          >
                            Continue
                          </Button>
                        </Stack>
                      )}
                      {!opening &&
                        ["done", "failed", "expired", "canceled"].includes(
                          state.phase,
                        ) && (
                          <Alert
                            severity={
                              state.phase === "done"
                                ? "success"
                                : state.phase === "failed"
                                  ? "error"
                                  : "info"
                            }
                          >
                            {state.message}
                          </Alert>
                        )}
                      {!opening && state.problem === "blocked" && (
                        <Button
                          component="a"
                          href={bankSites[bankLabels[bank]]}
                          target="_blank"
                          rel="noreferrer"
                          variant="outlined"
                        >
                          Open {bankLabels[bank]}
                        </Button>
                      )}
                      {!opening &&
                        (state.phase === "expired" ||
                          state.phase === "canceled" ||
                          state.phase === "failed") &&
                        !noStartButtonBanks.includes(bank) && (
                          <Button
                            variant="contained"
                            disabled={sent || (state.retryAt ?? 0) > Date.now()}
                            onClick={() => send(state, "start")}
                          >
                            Start again
                          </Button>
                        )}
                      {(state.phase === "idle" ||
                        (importAgain && state.phase === "done")) &&
                        !sent &&
                        !noStartButtonBanks.includes(bank) && (
                          <Button
                            variant="contained"
                            onClick={() => send(state, "start")}
                          >
                            {manualStartBanks.includes(bank)
                              ? "Import"
                              : "Reauthorize"}
                          </Button>
                        )}
                      {(busy || form || state.phase === "choose") &&
                        !state.connected && (
                          <Button
                            disabled={sent}
                            sx={{ alignSelf: "flex-start" }}
                            onClick={() => send(state, "cancel")}
                          >
                            Cancel
                          </Button>
                        )}
                    </>
                  )}
                </>
              )}
            </Stack>
          </Paper>
        </Box>
      </Container>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<ConnectionsPage />);
