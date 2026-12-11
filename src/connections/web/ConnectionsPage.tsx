// The connections page: keeps a WebSocket to the connections server and renders App with what it sends.
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { bankIds, type BankId } from "../../shared/banks";
import type { Command, Status } from "../../shared/connection-status";
import type { Pending, Statuses } from "@/lib/model";
import { App } from "@/views/App";
import { liveViewSupported, screenSource, type FrameListener, type ScreenLink } from "@/lib/screen";
import type { ScreenSource } from "@/views/LiveView";

// Banks read through an API have no browser, so no live view.
const browserless: readonly BankId[] = ["questrade"];

function selectedBank() {
  return bankIds.find((id) => "#" + id === location.hash);
}

function ConnectionsPage() {
  const [bank, select] = useState<BankId | undefined>(selectedBank);
  const [states, setStates] = useState<Statuses>({});
  const [online, setOnline] = useState(false);
  const [pending, setPending] = useState<Pending>();
  const [, refreshTime] = useState(0);
  const ws = useRef<WebSocket | undefined>(undefined);
  // The live view: which bank the page watches (sent again after a reconnect) and who gets frames.
  const watched = useRef<BankId | null>(null);
  const frames = useRef<FrameListener | undefined>(undefined);
  const sources = useMemo(() => {
    const link: ScreenLink = {
      watch(bank) {
        watched.current = bank;
        if (ws.current?.readyState === WebSocket.OPEN) {
          ws.current.send(JSON.stringify({ watch: bank }));
        }
      },
      listen(listener) {
        frames.current = listener;
      },
    };
    const map = new Map<BankId, ScreenSource>();
    for (const id of bankIds) {
      if (liveViewSupported && !browserless.includes(id)) map.set(id, screenSource(link, id));
    }
    return map;
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    function connect() {
      clearTimeout(timer);
      ws.current?.close();
      const url = new URL("/live", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const link = new WebSocket(url);
      link.binaryType = "arraybuffer";
      ws.current = link;
      link.onopen = () => {
        if (watched.current) link.send(JSON.stringify({ watch: watched.current }));
      };
      link.onmessage = (event) => {
        if (stopped || ws.current !== link) return;
        if (event.data instanceof ArrayBuffer) {
          frames.current?.(event.data);
          return;
        }
        if (typeof event.data !== "string") return;
        const message: Statuses = JSON.parse(event.data);
        setStates(message);
        setOnline(true);
        setPending((p) => (p && message[p.bank]?.revision === p.revision ? p : undefined));
      };
      link.onclose = () => {
        if (stopped || ws.current !== link) return;
        setOnline(false);
        setPending(undefined);
        timer = setTimeout(connect, 1500);
      };
      link.onerror = () => link.close();
    }
    const hash = () => select(selectedBank());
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
  // A command with no reply within 8 seconds means the link is stuck: reconnect.
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => ws.current?.close(), 8_000);
    return () => clearTimeout(timer);
  }, [pending]);
  // Re-render when a bank's "try again after" time passes, so its button comes back.
  const nextRetry = Math.min(
    ...Object.values(states).map((s) => (s?.retryAt && s.retryAt > Date.now() ? s.retryAt : Infinity)),
  );
  // Re-render every minute so "Synced 25 minutes ago" stays true.
  useEffect(() => {
    const timer = setInterval(() => refreshTime((t) => t + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!Number.isFinite(nextRetry)) return;
    const timer = setTimeout(() => refreshTime((t) => t + 1), nextRetry - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [nextRetry]);

  function command(s: Status, type: Command["type"], value?: string) {
    if (ws.current?.readyState !== WebSocket.OPEN) return false;
    ws.current.send(
      JSON.stringify({
        bank: s.bank,
        command: { type, attempt: s.attempt, revision: s.revision, value },
      }),
    );
    return true;
  }
  return (
    <App
      states={states}
      online={online}
      bank={bank}
      pending={pending}
      screen={(id) => sources.get(id)}
      onSend={(s, type, answer) => {
        if (pending || !command(s, type, answer)) return;
        setPending({ bank: s.bank, revision: s.revision, type });
      }}
      onSyncAll={(banks) => {
        for (const id of banks) {
          const s = states[id];
          if (s) command(s, "start");
        }
      }}
      onBack={() => {
        history.replaceState(null, "", location.pathname);
        select(undefined);
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(<ConnectionsPage />);
