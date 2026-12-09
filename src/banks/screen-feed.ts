// The live view: while someone watches, ffmpeg captures the bank browser's Xvfb display and
// encodes it as H.264, one access unit per message. The page decodes it with WebCodecs.
// Nothing touches the browser itself, and no frame is ever written to disk or the log.
import { spawn, type ChildProcess } from "node:child_process";

// One encoded frame and whether it is a key frame (a viewer can start decoding there).
export type ScreenListener = (frame: Buffer, key: boolean) => void;

const enabled = process.env.BROWSER_LIVE_VIEW !== "false";

// 30 frames a second, a key frame every 2 seconds so a new viewer waits at most that long.
// Baseline profile, level 4.0: the page configures its decoder as avc1.420028.
function ffmpegArgs(display: string) {
  return [
    "-loglevel", "error",
    "-f", "x11grab",
    "-draw_mouse", "0",
    "-framerate", "30",
    "-i", display,
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-profile:v", "baseline",
    "-level:v", "4.0",
    "-pix_fmt", "yuv420p",
    "-crf", "21",
    "-g", "60",
    "-keyint_min", "60",
    "-sc_threshold", "0",
    "-x264-params", "repeat-headers=1",
    "-bsf:v", "h264_metadata=aud=insert",
    "-f", "h264",
    "pipe:1",
  ];
}

// Splits an H.264 Annex B byte stream into access units. Each one starts with an access unit
// delimiter (NAL type 9), which ffmpeg inserts before every frame.
export class AccessUnits {
  private pending: Buffer = Buffer.alloc(0);
  private readonly emit: (frame: Buffer, key: boolean) => void;
  constructor(emit: (frame: Buffer, key: boolean) => void) {
    this.emit = emit;
  }

  push(chunk: Buffer) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let start = delimiterAt(this.pending, 0);
    if (start < 0) {
      // Keep only what could be the start of a delimiter.
      if (this.pending.length > 4) this.pending = this.pending.subarray(-4);
      return;
    }
    for (;;) {
      const next = delimiterAt(this.pending, start + 4);
      if (next < 0) break;
      const unit = this.pending.subarray(start, next);
      this.emit(Buffer.from(unit), isKey(unit));
      start = next;
    }
    this.pending = this.pending.subarray(start);
  }
}

// The offset of the next "00 00 01 09" (with a leading 00 when it is the 4-byte start code).
function delimiterAt(data: Buffer, from: number) {
  for (let i = Math.max(from, 0); i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3]! & 0x1f) === 9) {
      return i > 0 && data[i - 1] === 0 ? i - 1 : i;
    }
  }
  return -1;
}

// Whether an access unit holds an IDR slice (NAL type 5).
function isKey(unit: Buffer) {
  for (let i = 0; i + 3 < unit.length; i++) {
    if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1 && (unit[i + 3]! & 0x1f) === 5) {
      return true;
    }
  }
  return false;
}

// Joins the browser's display with the viewers. ffmpeg runs only while both exist.
class ScreenHub {
  private display?: string;
  private ffmpeg?: ChildProcess;
  // Each viewer waits for a key frame before it gets any frame.
  private readonly viewers = new Map<ScreenListener, { started: boolean }>();

  // BrowserBank calls this once the browser is up, and detach() when it closes.
  attach(display: string | undefined) {
    if (!enabled || !display) return;
    this.display = display;
    this.update();
  }

  detach() {
    this.display = undefined;
    this.update();
  }

  watch(listener: ScreenListener) {
    this.viewers.set(listener, { started: false });
    this.update();
    return () => {
      this.viewers.delete(listener);
      this.update();
    };
  }

  private update() {
    const wanted = Boolean(this.display && this.viewers.size);
    if (wanted && !this.ffmpeg) this.start(this.display!);
    if (!wanted && this.ffmpeg) this.stop();
  }

  private start(display: string) {
    for (const state of this.viewers.values()) state.started = false;
    const child = spawn("ffmpeg", ffmpegArgs(display), {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "", DISPLAY: display },
    });
    this.ffmpeg = child;
    const units = new AccessUnits((frame, key) => {
      for (const [listener, state] of this.viewers) {
        if (!state.started && !key) continue;
        state.started = true;
        listener(frame, key);
      }
    });
    child.stdout!.on("data", (chunk: Buffer) => units.push(chunk));
    // ffmpeg's own messages can name the display but never page content.
    child.stderr!.on("data", (chunk: Buffer) => {
      console.error(JSON.stringify({ event: "live_view_ffmpeg", message: String(chunk).slice(0, 300) }));
    });
    child.on("error", () => {
      console.error(JSON.stringify({ event: "live_view_unavailable" }));
    });
    child.on("exit", () => {
      if (this.ffmpeg === child) this.ffmpeg = undefined;
    });
  }

  private stop() {
    this.ffmpeg?.kill("SIGKILL");
    this.ffmpeg = undefined;
  }
}

export const screenHub = new ScreenHub();
