// Tests for reading and writing JSON files.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { readJson, writeJson } from "../../src/shared/state.ts";

const schema = z.object({ count: z.int() });

test("readJson returns what was saved, nothing when missing, and rejects a mismatch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "nested", "state.json");
  assert.equal(readJson(path, schema), undefined);
  writeJson(path, { count: 2 });
  assert.deepEqual(readJson(path, schema), { count: 2 });
  writeFileSync(path, JSON.stringify({ count: "two" }));
  assert.throws(() => readJson(path, schema));
});
