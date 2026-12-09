// Turns the live view's H.264 frames into pictures on a canvas with WebCodecs.
// Each binary message from the connections server is [bank index, key flag, access unit].
import { bankIds, type BankId } from "../../../shared/banks";
import type { ScreenSource } from "@/views/LiveView";

export type FrameListener = (data: ArrayBuffer) => void;

// What the page's socket offers the live view: say which bank to watch, and hear its frames.
export type ScreenLink = {
  watch(bank: BankId | null): void;
  listen(listener: FrameListener | undefined): void;
};

export const liveViewSupported = typeof VideoDecoder !== "undefined";

export function screenSource(link: ScreenLink, bank: BankId): ScreenSource {
  return (canvas, firstFrame) => {
    const context = canvas.getContext("2d");
    const index = bankIds.indexOf(bank);
    let shown = false;
    let waitingForKey = true;
    let decoder: VideoDecoder | undefined;

    function close() {
      if (decoder && decoder.state !== "closed") decoder.close();
    }

    function newDecoder() {
      close();
      waitingForKey = true;
      decoder = new VideoDecoder({
        output(frame) {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          context?.drawImage(frame, 0, 0);
          frame.close();
          if (!shown) {
            shown = true;
            firstFrame();
          }
        },
        // A decode error drops this decoder; the next key frame starts a new one.
        error: () => {
          decoder = undefined;
        },
      });
      // Annex B stream, Baseline profile level 4.0; no description, so SPS/PPS come in-band.
      decoder.configure({ codec: "avc1.420028", optimizeForLatency: true });
    }

    link.listen((data) => {
      const bytes = new Uint8Array(data);
      if (bytes.length < 3 || bytes[0] !== index) return;
      const key = bytes[1] === 1;
      if (!decoder || decoder.state !== "configured") {
        if (!key) return;
        newDecoder();
      }
      if (waitingForKey && !key) return;
      // Falling behind: drop the backlog and start again at the next key frame.
      if (decoder!.decodeQueueSize > 8) {
        if (!key) return;
        newDecoder();
      }
      waitingForKey = false;
      decoder!.decode(
        new EncodedVideoChunk({
          type: key ? "key" : "delta",
          timestamp: Math.round(performance.now() * 1000),
          data: bytes.subarray(2),
        }),
      );
    });
    link.watch(bank);
    return () => {
      link.watch(null);
      link.listen(undefined);
      close();
    };
  };
}
