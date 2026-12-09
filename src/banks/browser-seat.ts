// The one CloakBrowser seat the licence allows, shared by every bank container through a
// flock on BROWSER_SEAT_FILE (a file on a volume they all mount). Without that setting
// (tests, a Mac) there is no lock.
import { spawn } from "node:child_process";
import { once } from "node:events";

export type Seat = { release(): void };

// Waits until no other bank holds the seat, then holds it until release().
// `waiting` runs once if another bank holds it now.
export async function takeSeat(
  signal: AbortSignal,
  waiting: () => void = () => {},
  seatFile = process.env.BROWSER_SEAT_FILE,
): Promise<Seat> {
  signal.throwIfAborted();
  if (!seatFile) return { release() {} };
  // flock holds the lock while `cat` runs; cat exits when our end of its stdin closes,
  // including when this process dies, and the kernel then frees the lock.
  const holder = spawn(
    "flock",
    ["--nonblock", seatFile, "-c", "echo held; exec cat"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  if (await held(holder, signal)) return seatHeldBy(holder);
  waiting();
  const waiter = spawn("flock", [seatFile, "-c", "echo held; exec cat"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (await held(waiter, signal)) return seatHeldBy(waiter);
  throw new Error("Could not take the browser seat");
}

function seatHeldBy(holder: ReturnType<typeof spawn>): Seat {
  return {
    release() {
      holder.stdin?.end();
    },
  };
}

// True once flock prints "held"; false if it exits first (the nonblocking try found
// the seat taken). An abort ends the holder (closing cat's stdin frees a seat already
// taken; killing flock stops a wait) and throws.
async function held(holder: ReturnType<typeof spawn>, signal: AbortSignal) {
  const stop = () => {
    holder.stdin?.end();
    holder.kill();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const result = await Promise.race([
      once(holder.stdout!, "data").then(() => true),
      once(holder, "exit").then(() => false),
      once(holder, "error").then(([error]) => {
        throw error;
      }),
    ]);
    if (signal.aborted) stop();
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
