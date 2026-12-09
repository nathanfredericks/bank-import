// The live view's H.264 splitter: one access unit per frame, key frames marked.
import assert from "node:assert/strict";
import test from "node:test";
import { AccessUnits } from "../../src/banks/screen-feed.ts";

const aud = [0, 0, 0, 1, 0x09, 0xf0];
const sps = [0, 0, 0, 1, 0x67, 0x42, 0x00, 0x28];
const idr = [0, 0, 1, 0x65, 0x88, 0x84];
const slice = [0, 0, 1, 0x41, 0x9a, 0x02];

test("splits the stream at access unit delimiters, across chunk boundaries", () => {
  const units: { bytes: number[]; key: boolean }[] = [];
  const splitter = new AccessUnits((frame, key) => units.push({ bytes: [...frame], key }));
  const stream = Buffer.from([...aud, ...sps, ...idr, ...aud, ...slice, ...aud, ...slice, ...aud]);
  // Feed it in awkward pieces, splitting inside start codes.
  for (let i = 0; i < stream.length; i += 3) splitter.push(stream.subarray(i, i + 3));
  assert.deepEqual(units, [
    { bytes: [...aud, ...sps, ...idr], key: true },
    { bytes: [...aud, ...slice], key: false },
    { bytes: [...aud, ...slice], key: false },
  ]);
});
