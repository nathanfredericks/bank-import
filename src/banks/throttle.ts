import { ReaderError } from "../flow.ts";

export function throttled(retryAfter: string | null | undefined) {
  const value = retryAfter?.trim();
  const retryAt =
    value &&
    (/^\d+$/.test(value)
      ? Date.now() + Number(value) * 1000
      : Date.parse(value));
  return new ReaderError(
    "throttled",
    "The bank asked us to wait before trying again.",
    typeof retryAt === "number" &&
      Number.isSafeInteger(retryAt) &&
      retryAt >= Date.now()
      ? retryAt
      : undefined,
  );
}
