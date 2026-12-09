// Fixture page for reviewing the UI without a running sync. Not served; built only with --preview.
// Pick the open bank with the hash (#bmo); ?offline shows the reconnecting state.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { bankIds, type BankId } from "../../../shared/banks";
import type { Status } from "../../../shared/connection-status";
import type { Statuses } from "@/lib/model";
import { App } from "@/views/App";
import type { ScreenSource } from "@/views/LiveView";

const base = { attempt: "a", revision: 1, connected: false, attention: false, source: "owner" } as const;

const progressSteps = [
  "Opening the bank",
  "Signing in",
  "Checking your code",
  "Reading accounts",
  "Reading transactions",
  "Checking with YNAB",
];

function fixtures(step: number): Statuses {
  return {
    bmo: {
      ...base, bank: "bmo", phase: "code", method: "Text message", digits: 6,
      message: "Enter the 6-digit code BMO sent to your phone.", attention: true,
    },
    "rogers-bank": {
      ...base, bank: "rogers-bank", phase: "done", connected: true, source: "schedule",
      message: "Imported 4 new transactions.",
    },
    "eq-bank": { ...base, bank: "eq-bank", phase: "idle", message: "" },
    nbdb: {
      ...base, bank: "nbdb", phase: step >= 3 ? "fetching" : "working", connected: step >= 3,
      source: "schedule", message: progressSteps[step % progressSteps.length]!,
    },
    questrade: {
      ...base, bank: "questrade", phase: "done", connected: true, preview: true, source: "schedule",
      message: "Checked your accounts. Nothing changed in YNAB.",
    },
    tangerine: {
      ...base, bank: "tangerine", phase: "failed", problem: "blocked", attention: true,
      message: "Tangerine needs you to sign in on its website first. Open Tangerine, then start again.",
    },
    amex: {
      ...base, bank: "amex", phase: "choose", options: ["Email", "Text message"], attention: true,
      message: "Choose where American Express Canada sends your code.",
    },
  } satisfies Record<BankId, Status>;
}

// Draws a pretend bank sign-in page that redraws once a second, like a live screen.
const fakeScreen: ScreenSource = (canvas, firstFrame) => {
  const g = canvas.getContext("2d")!;
  let tick = 0;
  const draw = () => {
    g.fillStyle = "#f4f5f7";
    g.fillRect(0, 0, 1280, 960);
    g.fillStyle = "#dfe3e8";
    g.fillRect(0, 0, 1280, 88);
    g.fillStyle = "#0a5bd8";
    g.fillRect(48, 28, 180, 32);
    g.fillStyle = "#ffffff";
    g.fillRect(390, 200, 500, 460);
    g.fillStyle = "#1b1f24";
    g.font = "600 34px system-ui";
    g.fillText("Sign in", 440, 280);
    g.font = "22px system-ui";
    g.fillText("Enter your verification code", 440, 340);
    for (let i = 0; i < 6; i++) {
      g.strokeStyle = i === tick % 6 ? "#0a5bd8" : "#b8c0ca";
      g.lineWidth = 3;
      g.strokeRect(440 + i * 66, 380, 54, 70);
    }
    g.fillStyle = "#0a5bd8";
    g.fillRect(440, 520, 400, 64);
    tick++;
  };
  const timer = setInterval(draw, 1000);
  const shown = setTimeout(() => (draw(), firstFrame()), 700);
  return () => (clearInterval(timer), clearTimeout(shown));
};

function Preview() {
  const [bank, setBank] = useState(() => bankIds.find((id) => "#" + id === location.hash));
  const [step, setStep] = useState(0);
  useEffect(() => {
    const hash = () => setBank(bankIds.find((id) => "#" + id === location.hash));
    window.addEventListener("hashchange", hash);
    const timer = setInterval(() => setStep((s) => s + 1), 1800);
    return () => (window.removeEventListener("hashchange", hash), clearInterval(timer));
  }, []);
  const offline = location.search.includes("offline");
  return (
    <App
      states={offline ? {} : fixtures(step)}
      online={!offline}
      bank={bank}
      screen={(id) => (id === "questrade" ? undefined : fakeScreen)}
      onSend={(s, type, value) => console.log("send", s.bank, type, value)}
      onRefreshAll={(banks) => console.log("refresh", banks)}
      onBack={() => (history.replaceState(null, "", location.pathname + location.search), setBank(undefined))}
    />
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
