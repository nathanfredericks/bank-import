// Dates in Halifax time, and the date windows and start-date settings banks read.
import { z } from "zod";
import { required } from "./env.ts";

export const halifaxTimeZone = "America/Halifax";

const halifaxDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: halifaxTimeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function halifaxDate(now = new Date()) {
  return halifaxDay.format(now);
}

export function halifaxWindow(days: number, now = new Date()) {
  const toDate = halifaxDate(now);
  const start = new Date(toDate + "T00:00:00Z");
  start.setUTCDate(start.getUTCDate() - days);
  return { fromDate: start.toISOString().slice(0, 10), toDate };
}

export type PostedWindow = { start: string; end: string };

export function dateSetting(name: string) {
  const value = required(name);
  if (!z.iso.date().safeParse(value).success)
    throw new Error(name + " must be a YYYY-MM-DD date");
  return value;
}

export function postedWindow(name: string, start: string): PostedWindow {
  const end = halifaxDate();
  if (start > end) throw new Error(name + " is after today");
  return { start, end };
}
