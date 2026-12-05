// Reads JSON files with a schema, and writes them atomically.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { z } from "zod";

export function readJson<T>(path: string, schema: z.ZodType<T>) {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return schema.parse(JSON.parse(text));
}

export function writeJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".new";
  writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flush: true });
  renameSync(temporary, path);
}
